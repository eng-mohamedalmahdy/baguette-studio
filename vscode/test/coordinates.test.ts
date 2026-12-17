import assert from 'node:assert/strict';
import test from 'node:test';
import { edgeFor, routeDroppedFile, sanitizeFileName, toImageCoords } from '../src/coordinates';

test('toImageCoords handles 0, 90, 180, 270 degree view rotations', () => {
  // 100x200 image
  assert.deepEqual(toImageCoords(0, 0, 100, 200, 0), { x: 0, y: 0 });
  assert.deepEqual(toImageCoords(1, 1, 100, 200, 0), { x: 99, y: 199 });

  // 90° clockwise display rotation -> inverse maps (dx, dy) to (dy, 1 - dx)
  assert.deepEqual(toImageCoords(0, 0, 100, 200, 1), { x: 0, y: 199 });
  assert.deepEqual(toImageCoords(1, 0, 100, 200, 1), { x: 0, y: 0 });
  assert.deepEqual(toImageCoords(0, 1, 100, 200, 1), { x: 99, y: 199 });

  // 180°
  assert.deepEqual(toImageCoords(0, 0, 100, 200, 2), { x: 99, y: 199 });

  // 270°
  assert.deepEqual(toImageCoords(0, 0, 100, 200, 3), { x: 99, y: 0 });

  // Clamps out-of-bounds values
  assert.deepEqual(toImageCoords(-0.5, 1.5, 100, 200, 0), { x: 0, y: 199 });
});

test('edgeFor detects left, right, top, bottom, and center', () => {
  assert.equal(edgeFor(1, 500, 1000, 1000), 'left');
  assert.equal(edgeFor(990, 500, 1000, 1000), 'right');
  assert.equal(edgeFor(500, 950, 1000, 1000), 'bottom');
  assert.equal(edgeFor(500, 30, 1000, 1000), 'top');
  assert.equal(edgeFor(500, 500, 1000, 1000), undefined);
});

test('sanitizeFileName strips path traversal and unsafe characters', () => {
  assert.equal(sanitizeFileName('iPhone 16 Pro'), 'iPhone_16_Pro');
  assert.equal(sanitizeFileName('../../etc/passwd'), '_.._etc_passwd');
  assert.equal(sanitizeFileName('...'), 'device');
  assert.equal(sanitizeFileName(''), 'device');
});

test('routeDroppedFile classifies installable, media, and Files app documents', () => {
  assert.equal(routeDroppedFile('MyApp.app'), 'install');
  assert.equal(routeDroppedFile('Build.IPA'), 'install');
  assert.equal(routeDroppedFile('photo.HEIC'), 'addmedia');
  assert.equal(routeDroppedFile('clip.mp4'), 'addmedia');
  assert.equal(routeDroppedFile('contact.vcf'), 'addmedia');
  assert.equal(routeDroppedFile('document.pdf'), 'filesApp');
  assert.equal(routeDroppedFile('README'), 'filesApp');
});
