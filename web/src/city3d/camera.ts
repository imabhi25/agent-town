import { PerspectiveCamera, Vector3 } from "three";

// Camera maths, pure so it is unit tested without WebGL.
export const FOV = 35; // vertical, degrees
export const ELEVATION = 40; // degrees above the horizon
// Turned 45 degrees round the board, so it reads as a diamond like the owner's mockup (an isometric
// look): the camera sits off the south-west corner, so stage 1 is the nearest block.
export const AZIMUTH = 45;

/**
 * Distance at which the whole board fits. The board is projected through the real camera (so the
 * perspective, which makes the near edge wider, is accounted for): its widest point takes `fill`
 * (85%) of the viewport width and it never takes more than 94% of the height. Found by bisection.
 */
export function fitDistance(boardW: number, boardD: number, aspect: number, fill = 0.85): number {
  return fitFrame(boardW, boardD, aspect, fill, false).distance;
}

/** Perspective makes the nearest corner extend farther down than the far one
 * extends up. Center the projected board, leaving room for the trees at the rim. */
export function fitFrame(boardW: number, boardD: number, aspect: number, fill = 0.93, center = true) {
  const cam = new PerspectiveCamera(FOV, aspect, 0.5, 400);
  const corners = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([sx, sz]) => new Vector3((sx * boardW) / 2, -0.6, (sz * boardD) / 2));
  const bounds = (d: number) => {
    const [x, y, z] = cameraPosition(d);
    cam.position.set(x, y, z);
    cam.lookAt(0, 0, 0);
    cam.updateMatrixWorld(true);
    cam.updateProjectionMatrix();
    let mx = 0, bottom = Infinity, top = -Infinity;
    for (const c of corners) {
      const p = c.clone().project(cam);
      mx = Math.max(mx, Math.abs(p.x));
      bottom = Math.min(bottom, p.y);
      top = Math.max(top, p.y);
    }
    const fitsY = center ? top - bottom <= 1.72 : Math.max(-bottom, top) <= 0.94;
    return { fits: mx <= fill && fitsY, shiftY: center ? -(bottom + top) / 4 : 0 };
  };
  let lo = 8, hi = Math.max(300, 120 / aspect);
  for (let i = 0; i < 40; i++) {
    const mid = (lo + hi) / 2;
    if (bounds(mid).fits) hi = mid;
    else lo = mid;
  }
  return { distance: hi, shiftY: bounds(hi).shiftY };
}

/** Zoom limits are relative to the fit distance, so any screen size zooms the same amount. */
export const zoomRange = (fit: number) => ({ min: fit * 0.45, max: fit * 1.15 });

/** Camera position for a given distance, looking at the origin from ELEVATION degrees up, AZIMUTH
 * degrees round from +z towards -x. */
export function cameraPosition(distance: number): [number, number, number] {
  const e = (ELEVATION * Math.PI) / 180;
  const a = (AZIMUTH * Math.PI) / 180;
  const flat = Math.cos(e) * distance;
  return [-Math.sin(a) * flat, Math.sin(e) * distance, Math.cos(a) * flat];
}
