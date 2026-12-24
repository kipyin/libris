// Bun does not read the import map in frontend/app/index.html. Point `three` at the vendored build
// before any test imports the app.
import { mock } from 'bun:test';
import * as THREE from '../vendor/three/three.module.min.js';

mock.module('three', () => THREE);
