import { El } from "../elems.js"
import { createEl } from "../utils.js"
import { getSettings, setSettings, ST } from "./settings/Settings.js"

const MAX_DISPLAY_WIDTH = 1920
const OVERLAY_DISTANCE = 55
const PICKER_SCALE = 2.5
const DRAG_THRESHOLD_PX = 5

let overlay = null
let dialogState = null
let savedRayOrigins = []
let cleanupHandlers = []
let previewRaf = 0

export const isKeyColorPickerOpen = () => !!overlay

const getCameraOverlayTransform = () => {
    const camObj = El.camera?.object3D
    if (!camObj || typeof THREE === 'undefined') {
        return {
            position: `0 0 -${OVERLAY_DISTANCE}`,
            rotation: '0 0 0',
        }
    }

    camObj.updateMatrixWorld(true)
    const camPos = new THREE.Vector3()
    const camQuat = new THREE.Quaternion()
    camObj.getWorldPosition(camPos)
    camObj.getWorldQuaternion(camQuat)

    const forward = new THREE.Vector3(0, 0, -1).applyQuaternion(camQuat).normalize()
    const pos = camPos.clone().addScaledVector(forward, OVERLAY_DISTANCE)

    const targetObj = new THREE.Object3D()
    targetObj.position.copy(pos)
    if (Math.abs(forward.y) < 0.99) {
        targetObj.lookAt(camPos)
    } else {
        targetObj.quaternion.copy(camQuat)
    }

    const euler = new THREE.Euler().setFromQuaternion(targetObj.quaternion, 'YXZ')
    const deg = THREE.MathUtils.radToDeg

    return {
        position: `${pos.x} ${pos.y} ${pos.z}`,
        rotation: `${deg(euler.x)} ${deg(euler.y)} ${deg(euler.z)}`,
    }
}

const enableEntityCursor = () => {
    if (!El.ascene || savedRayOrigins.length > 0) { return }
    for (const el of El.ascene.querySelectorAll('[cursor]')) {
        const origin = el.components.cursor?.data?.rayOrigin
        if (origin !== 'mouse') { continue }
        savedRayOrigins.push({ el, origin })
        el.setAttribute('cursor', 'rayOrigin', 'entity')
    }
}

const restoreCursorOrigins = () => {
    const origins = savedRayOrigins
    savedRayOrigins = []
    if (!origins.length) { return }

    const manualLook = document.querySelector('#input')?.components['control-mapper']?.manualLook
    if (manualLook) { return }

    for (const saved of origins) {
        if (saved.el.isConnected && saved.el.components.cursor) {
            saved.el.setAttribute('cursor', 'rayOrigin', saved.origin)
        }
    }
}

const attachDragGuard = () => {
    const canvas = El.ascene?.canvas
    if (!canvas) { return () => false }

    let downPos = null
    let dragged = false
    let resetTimer = 0

    const getPoint = (e) => {
        if (e.touches && e.touches.length > 0) {
            return { x: e.touches[0].clientX, y: e.touches[0].clientY }
        }
        return { x: e.clientX, y: e.clientY }
    }

    const onDown = (e) => {
        if (resetTimer) {
            clearTimeout(resetTimer)
            resetTimer = 0
        }
        if (e.touches && e.touches.length !== 1) {
            downPos = null
            return
        }
        downPos = getPoint(e)
        dragged = false
    }

    const onMove = (e) => {
        if (!downPos) { return }
        if (e.touches && e.touches.length !== 1) { return }
        const pt = getPoint(e)
        if (Math.hypot(pt.x - downPos.x, pt.y - downPos.y) > DRAG_THRESHOLD_PX) {
            dragged = true
        }
    }

    const onUp = () => {
        downPos = null
        resetTimer = setTimeout(() => {
            dragged = false
            resetTimer = 0
        }, 0)
    }

    canvas.addEventListener('mousedown', onDown, true)
    window.addEventListener('mousemove', onMove, true)
    window.addEventListener('mouseup', onUp, true)
    canvas.addEventListener('touchstart', onDown, { capture: true, passive: true })
    window.addEventListener('touchmove', onMove, { capture: true, passive: true })
    window.addEventListener('touchend', onUp, true)
    window.addEventListener('touchcancel', onUp, true)

    cleanupHandlers.push(() => {
        if (resetTimer) { clearTimeout(resetTimer) }
        canvas.removeEventListener('mousedown', onDown, true)
        window.removeEventListener('mousemove', onMove, true)
        window.removeEventListener('mouseup', onUp, true)
        canvas.removeEventListener('touchstart', onDown, true)
        window.removeEventListener('touchmove', onMove, true)
        window.removeEventListener('touchend', onUp, true)
        window.removeEventListener('touchcancel', onUp, true)
    })

    return () => dragged
}

const suppressDialog = () => {
    const dialog = El.dialog
    if (!dialog || dialogState) { return }

    const clickables = Array.from(dialog.querySelectorAll("[clickable]"))
    if (dialog.hasAttribute("clickable")) { clickables.push(dialog) }

    dialogState = {
        visible: dialog.object3D ? dialog.object3D.visible : true,
        clickables,
    }

    for (const el of clickables) { el.removeAttribute("clickable") }
    if (dialog.object3D) { dialog.object3D.visible = false }
}

const restoreDialog = () => {
    if (!dialogState) { return }

    const dialog = El.dialog
    const state = dialogState
    dialogState = null

    if (!dialog) { return }

    for (const el of state.clickables) {
        if (el.isConnected && !el.hasAttribute("clickable")) {
            el.setAttribute("clickable", "")
        }
    }

    if (dialog.object3D) {
        dialog.object3D.visible = state.visible && dialog.children.length > 0
    }
}

export const closeKeyColorPicker = () => {
    if (previewRaf) {
        cancelAnimationFrame(previewRaf)
        previewRaf = 0
    }
    for (const cleanup of cleanupHandlers) { cleanup() }
    cleanupHandlers = []
    if (overlay && overlay.parentNode) {
        overlay.parentNode.removeChild(overlay)
    }
    overlay = null
    restoreCursorOrigins()
    restoreDialog()
}

const closePicker = closeKeyColorPicker

const toHex = (r, g, b) => {
    return '#' + [r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('').toUpperCase()
}

const sampleHexAtUV = (frame, uv) => {
    const x = Math.min(frame.sample.width - 1, Math.max(0, Math.floor(uv.x * frame.sample.width)))
    const y = Math.min(frame.sample.height - 1, Math.max(0, Math.floor((1 - uv.y) * frame.sample.height)))
    const pixel = frame.sampleCtx.getImageData(x, y, 1, 1).data
    return toHex(pixel[0], pixel[1], pixel[2])
}

const createOverlay = () => {
    const transform = getCameraOverlayTransform()
    const group = createEl('a-entity', {
        ...transform,
        scale: `${PICKER_SCALE} ${PICKER_SCALE} 1`,
    }, [], El.ascene)

    suppressDialog()
    enableEntityCursor()
    const wasDrag = attachDragGuard()
    overlay = group

    return { group, wasDrag }
}

const showMessage = (message) => {
    closePicker()

    const width = 28
    const height = 12
    const { group, wasDrag } = createOverlay()

    createEl('a-plane', {
        geometry: `width: ${width}; height: ${height}`,
        material: 'shader: flat; color: #111; opacity: 0.96; transparent: true;',
        position: '0 0 0',
    }, [], group)

    createEl('a-entity', {
        text: `value: ${message}; align: center; width: 10; color: #fff;`,
        position: '0 1 0.1',
    }, [], group)

    const cancel = createEl('a-plane', {
        geometry: 'width: 8; height: 2.2',
        material: 'color: #A15807;',
        position: '0 -3.5 0.1',
        clickable: '',
        'button-highlight': '',
        text: 'value: cancel; align: center; width: 8; zOffset: 0.2;',
    }, [], group)

    cancel.addEventListener('click', () => {
        if (wasDrag()) { return }
        closePicker()
    })
}

const captureFrame = () => {
    const video = El.video
    if (!video || video.readyState < 2 || !video.videoWidth || !video.videoHeight) {
        return null
    }

    const sample = document.createElement('canvas')
    sample.width = video.videoWidth
    sample.height = video.videoHeight

    const sampleCtx = sample.getContext('2d', { willReadFrequently: true })
    sampleCtx.drawImage(video, 0, 0, sample.width, sample.height)

    const scale = Math.min(1, MAX_DISPLAY_WIDTH / sample.width)
    const display = document.createElement('canvas')
    display.width = Math.max(1, Math.round(sample.width * scale))
    display.height = Math.max(1, Math.round(sample.height * scale))

    const displayCtx = display.getContext('2d')
    displayCtx.drawImage(sample, 0, 0, display.width, display.height)

    return {
        sample,
        sampleCtx,
        url: display.toDataURL('image/png'),
    }
}

export const openKeyColorPicker = (onPick) => {
    closePicker()

    let frame = null
    try {
        frame = captureFrame()
    } catch (err) {
        console.error('key color picker: failed to capture video frame', err)
        showMessage('Could not read the video frame')
        return
    }

    if (!frame) {
        showMessage('Load a video before picking a color')
        return
    }

    const aspect = frame.sample.width / frame.sample.height
    let imgH = 18
    let imgW = imgH * aspect
    if (imgW > 34) {
        imgW = 34
        imgH = imgW / aspect
    }

    const panelW = Math.max(28, imgW + 4)
    const panelH = imgH + 10
    const titleY = panelH / 2 - 1.6
    const currentY = panelH / 2 - 3.2
    const hintY = -panelH / 2 + 4
    const cancelY = -panelH / 2 + 1.8

    const color = getSettings(ST.KEY_COLOR) || '#00FF00'

    const { group, wasDrag } = createOverlay()

    createEl('a-plane', {
        geometry: `width: ${panelW}; height: ${panelH}`,
        material: 'shader: flat; color: #111; opacity: 0.96; transparent: true;',
        position: '0 0 0',
    }, [], group)

    createEl('a-entity', {
        text: 'value: Pick chroma key color; align: center; width: 11; color: #fff;',
        position: `0 ${titleY} 0.1`,
    }, [], group)

    const swatch = createEl('a-plane', {
        geometry: 'width: 1.8; height: 1.8',
        material: `shader: flat; color: ${color};`,
        position: `${-panelW / 2 + 2.2} ${currentY} 0.1`,
    }, [], group)

    const colorText = createEl('a-entity', {
        text: `value: ${color}; align: left; width: 7; color: #fff;`,
        position: `${-panelW / 2 + 4.1} ${currentY} 0.1`,
    }, [], group)

    const image = createEl('a-image', {
        src: frame.url,
        geometry: `width: ${imgW}; height: ${imgH}`,
        position: '0 0.8 0.05',
        clickable: '',
    }, [], group)

    createEl('a-entity', {
        text: 'value: Move camera center over color and click; align: center; width: 12; color: #ddd;',
        position: `0 ${hintY} 0.1`,
    }, [], group)

    const cancel = createEl('a-plane', {
        geometry: 'width: 8; height: 2.2',
        material: 'color: #A15807;',
        position: `0 ${cancelY} 0.1`,
        clickable: '',
        'button-highlight': '',
        text: 'value: cancel; align: center; width: 8; zOffset: 0.2;',
    }, [], group)

    cancel.addEventListener('click', () => {
        if (wasDrag()) { return }
        closePicker()
    })

    let done = false
    let activeRaycaster = null
    let lastPreviewColor = color
    let lastUvX = -1
    let lastUvY = -1

    const setPreviewColor = (hex) => {
        if (hex === lastPreviewColor) { return }
        lastPreviewColor = hex
        swatch.setAttribute('material', 'color', hex)
        colorText.setAttribute('text', 'value', hex)
    }

    image.addEventListener('raycaster-intersected', (e) => {
        activeRaycaster = e.detail?.el || null
    })

    image.addEventListener('raycaster-intersected-cleared', (e) => {
        if (activeRaycaster === e.detail?.el) {
            activeRaycaster = null
            lastUvX = -1
            lastUvY = -1
            setPreviewColor(color)
        }
    })

    const updatePreview = () => {
        if (done || !overlay) { return }
        if (activeRaycaster) {
            const uv = activeRaycaster.components?.raycaster?.getIntersection(image)?.uv
            if (uv && (uv.x !== lastUvX || uv.y !== lastUvY)) {
                lastUvX = uv.x
                lastUvY = uv.y
                try {
                    setPreviewColor(sampleHexAtUV(frame, uv))
                } catch {
                    // ignore transient preview errors; click handles reporting
                }
            }
        }
        previewRaf = requestAnimationFrame(updatePreview)
    }
    previewRaf = requestAnimationFrame(updatePreview)

    image.addEventListener('click', (e) => {
        if (done || wasDrag()) { return }

        const uv = e.detail?.intersection?.uv || activeRaycaster?.components?.raycaster?.getIntersection(image)?.uv
        if (!uv) { return }

        let picked = null
        try {
            picked = sampleHexAtUV(frame, uv)
        } catch (err) {
            console.error('key color picker: failed to read video pixel', err)
            showMessage('Could not read the video frame')
            return
        }

        done = true
        setSettings(ST.KEY_COLOR, picked)
        if (onPick) { onPick(picked) }
        closePicker()
    })
}
