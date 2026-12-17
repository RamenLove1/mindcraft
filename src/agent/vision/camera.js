import { Viewer } from 'prismarine-viewer/viewer/lib/viewer.js';
import { WorldView } from 'prismarine-viewer/viewer/lib/worldView.js';
import { getBufferFromStream } from 'prismarine-viewer/viewer/lib/simpleUtils.js';
import { getVersion, supportedVersions } from 'prismarine-viewer/viewer/lib/version.js';

import THREE from 'three';
import { createCanvas } from 'node-canvas-webgl/lib/index.js';
import fs from 'fs/promises';
import { Vec3 } from 'vec3';
import { EventEmitter } from 'events';

import worker_threads from 'worker_threads';
global.Worker = worker_threads.Worker;
// the viewer's entity models use THREE as a global, the way its browser bundle provides it
global.THREE = THREE;


export class Camera extends EventEmitter {
    constructor (bot, fp, viewDistance = 12) {
        super();
        this.bot = bot;
        this.fp = fp;
        this.viewDistance = viewDistance; // in chunks. memory grows with its square
        this.width = 800;
        this.height = 512;
        this.canvas = createCanvas(this.width, this.height);
        this.renderer = new THREE.WebGLRenderer({ canvas: this.canvas });
        // each meshing worker keeps its own copy of the world and block data, about 350 MB, so use one
        this.viewer = new Viewer(this.renderer, 1);
        this.ready = false;
        this.closed = false;
        this.error = null;
        // the viewer starts a tween for every move of every entity, and only viewer.update() ends and frees them.
        // render() calls it, but with nobody watching the view nothing renders, and the tweens pile up until the
        // process is out of memory (about 30 MB a minute standing in the open, far more among mobs)
        this.tween_timer = setInterval(() => this.viewer.update(), 250);
        this.tween_timer.unref?.();
        this._init().then(() => {
            if (this.closed) return;
            this.ready = true;
            this.emit('ready');
        }).catch((err) => {
            this.error = err;
            console.warn('Camera failed to start:', err);
        });
    }

    /** Stops following the bot and frees the worker and renderer. The camera can't be used after. */
    close() {
        if (this.closed) return;
        this.closed = true;
        this.ready = false;
        clearInterval(this.tween_timer);
        this.viewer.update();
        try { this.worldView?.removeListenersFromBot(this.bot); } catch { /* it never finished starting */ }
        for (const worker of this.viewer.world.workers) worker.terminate();
        // renderer.dispose() needs a browser window in node, so free the headless GL context directly
        try { this.renderer.getContext().getExtension('STACKGL_destroy_context')?.destroy(); }
        catch (err) { console.warn('Could not free the camera\'s GL context:', err.message); }
    }
  
    async _init () {
        const botPos = this.bot.entity.position;
        const center = new Vec3(botPos.x, botPos.y+this.bot.entity.height, botPos.z);
        // prismarine-viewer only has block models and textures for some versions, so use the closest set it has.
        // chunks still have to be decoded with the real version, or block state ids map to the wrong blocks.
        const assetVersion = getVersion(this.bot.version) ?? supportedVersions[supportedVersions.length - 1];
        this.viewer.setVersion(assetVersion);
        if (assetVersion !== this.bot.version) {
            for (const worker of this.viewer.world.workers) {
                worker.postMessage({ type: 'version', version: this.bot.version });
            }
        }
        // Load world
        const worldView = new WorldView(this.bot.world, this.viewDistance, center);
        this.worldView = worldView;
        this.viewer.listen(worldView);
        worldView.listenToBot(this.bot);
        await worldView.init(center);
    }
  
    /**
     * Renders what the bot sees.
     * @param {number} quality - JPEG quality, 0 to 1.
     * @param {{crosshair?: boolean, outline?: number[]}} [overlay] - draw the crosshair, and the game's thin dark
     *   outline around a box [x0, y0, z0, x1, y1, z1] in world coordinates (the block a click would act on).
     * @returns {Promise<Buffer>} the picture as a JPEG.
     */
    async render(quality = 1, overlay = {}) {
        // from the eyes (1.62 above the feet standing, as Mineflayer and the game have it), so the middle of the
        // picture is where the bot looks. The viewer's own first-person camera would glide there over 50 ms
        const eye = this.bot.entity.position.offset(0, this.bot.entity.eyeHeight ?? 1.62, 0);
        await this.worldView.updatePosition(eye);
        this.viewer.setFirstPersonCamera(null, this.bot.entity.yaw, this.bot.entity.pitch);
        this.viewer.update();
        this.viewer.camera.position.set(eye.x, eye.y, eye.z);
        let outline = null;
        if (overlay.outline) {
            const [x0, y0, z0, x1, y1, z1] = overlay.outline;
            const e = 0.002; // just outside the faces, as the game draws it
            outline = new THREE.LineSegments(new THREE.EdgesGeometry(new THREE.BoxGeometry(x1 - x0 + 2 * e, y1 - y0 + 2 * e, z1 - z0 + 2 * e)),
                new THREE.LineBasicMaterial({ color: 0x000000, transparent: true, opacity: 0.8 }));
            outline.position.set((x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2);
            this.viewer.scene.add(outline);
        }
        this.renderer.render(this.viewer.scene, this.viewer.camera);
        if (outline) {
            this.viewer.scene.remove(outline);
            outline.geometry.dispose();
            outline.material.dispose();
        }
        if (overlay.crosshair)
            this._drawCrosshair();

        const imageStream = this.canvas.createJPEGStream({
            bufsize: 4096,
            quality,
            progressive: false
        });
        return await getBufferFromStream(imageStream);
    }

    // a white cross with a dark edge in the middle, drawn over the picture
    _drawCrosshair() {
        if (!this.hud) {
            const scene = new THREE.Scene();
            const cam = new THREE.OrthographicCamera(-this.width / 2, this.width / 2, this.height / 2, -this.height / 2, -1, 1);
            const bar = (w, h, color) => new THREE.Mesh(new THREE.PlaneGeometry(w, h), new THREE.MeshBasicMaterial({ color }));
            scene.add(bar(24, 5, 0x202020), bar(5, 24, 0x202020), bar(20, 2, 0xffffff), bar(2, 20, 0xffffff));
            this.hud = { scene, cam };
        }
        const autoClear = this.renderer.autoClear;
        this.renderer.autoClear = false;
        this.renderer.clearDepth();
        this.renderer.render(this.hud.scene, this.hud.cam);
        this.renderer.autoClear = autoClear;
    }

    async capture() {
        const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
        const filename = `screenshot_${timestamp}`;

        const buf = await this.render();
        await this._ensureScreenshotDirectory();
        await fs.writeFile(`${this.fp}/${filename}.jpg`, buf);
        console.log('saved', filename);
        return filename;
    }

    async _ensureScreenshotDirectory() {
        let stats;
        try {
            stats = await fs.stat(this.fp);
        } catch (e) {
            if (!stats?.isDirectory()) {
                await fs.mkdir(this.fp);
            }
        }
    }
}
  
