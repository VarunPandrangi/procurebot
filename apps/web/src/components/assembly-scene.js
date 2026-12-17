import {
  ACESFilmicToneMapping, CanvasTexture, Color, CylinderGeometry, DirectionalLight, ExtrudeGeometry,
  Group, HemisphereLight, Mesh, MeshPhysicalMaterial, Path, PerspectiveCamera,
  PMREMGenerator, RepeatWrapping, Scene, Shape, TorusGeometry, WebGLRenderer, MathUtils,
} from 'three';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';

const TAU = Math.PI * 2;
const HOLES = Array.from({ length: 6 }, (_, index) => {
  const angle = TAU * (index + .5) / 6;
  return [1.32 * Math.cos(angle), 1.32 * Math.sin(angle)];
});

function machinedRing(radius, bore, thickness, boltHoles = []) {
  const shape = new Shape();
  shape.absarc(0, 0, radius, 0, TAU, false);
  for (const [x, y, holeRadius] of [[0, 0, bore], ...boltHoles]) {
    const hole = new Path();
    hole.absarc(x, y, holeRadius, 0, TAU, true);
    shape.holes.push(hole);
  }
  return new ExtrudeGeometry(shape, {
    depth: thickness, bevelEnabled: true, bevelSegments: 3,
    bevelSize: .045, bevelThickness: .038, curveSegments: 52,
  });
}

function machiningTexture() {
  const image = document.createElement('canvas');
  const size = 512;
  image.width = image.height = size;
  const context = image.getContext('2d');
  const texture = context.createImageData(size, size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const radius = Math.hypot(x - size / 2, y - size / 2);
      const cutting = 12 * Math.sin(radius * 1.9) + 7 * Math.sin(radius * .38);
      const grain = ((x * 7219 ^ y * 131) % 31) - 15;
      const lightness = 170 + cutting + grain;
      const offset = (y * size + x) * 4;
      texture.data[offset] = lightness;
      texture.data[offset + 1] = lightness;
      texture.data[offset + 2] = lightness;
      texture.data[offset + 3] = 255;
    }
  }
  context.putImageData(texture, 0, 0);
  const map = new CanvasTexture(image);
  map.wrapS = map.wrapT = RepeatWrapping;
  map.repeat.set(.27, .27);
  map.offset.set(.5, .5);
  return map;
}

function metal(color, roughness, machining) {
  return new MeshPhysicalMaterial({
    color, roughness, metalness: .92, clearcoat: .16,
    roughnessMap: machining, bumpMap: machining, bumpScale: .016,
  });
}

function createAssembly(scene) {
  const assembly = new Group();
  scene.add(assembly);
  const machining = machiningTexture();
  const steel = metal('#b5c5db', .45, machining);
  const core = metal('#566b8b', .37, machining);
  const bronze = metal('#aa6f40', .46, machining);
  const grooves = metal('#62748a', .53, machining);

  const flange = new Mesh(machinedRing(1.72, .76, .22, HOLES.map(([x, y]) => [x, y, .157])), steel);
  flange.position.z = -.43;
  assembly.add(flange);

  const collar = new Mesh(machinedRing(1.055, .76, .51), core);
  collar.position.z = -.18;
  assembly.add(collar);

  for (const radius of [.87, .91, .95, 1.59, 1.63, 1.67]) {
    const line = new Mesh(new TorusGeometry(radius, .007, 5, 132), grooves);
    line.position.z = radius < 1 ? .363 : -.175;
    assembly.add(line);
  }

  const bearing = new Mesh(machinedRing(.733, .51, .27), bronze);
  assembly.add(bearing);

  const [x, y] = HOLES[1];
  const fastener = new Group();
  fastener.position.set(x, y, .58);
  assembly.add(fastener);
  const head = new Mesh(new CylinderGeometry(.219, .229, .16, 6), steel);
  const shaft = new Mesh(new CylinderGeometry(.083, .102, .72, 40), core);
  for (const part of [head, shaft]) part.rotation.x = Math.PI / 2;
  shaft.position.z = -.41;
  fastener.add(head, shaft);
  const thread = new TorusGeometry(.104, .017, 5, 30);
  for (let index = 0; index < 13; index++) {
    const ridge = new Mesh(thread, steel);
    ridge.position.z = -.14 - index * .048;
    fastener.add(ridge);
  }
  return { assembly, bearing, fastener, machining };
}

export function mountAssembly(host, getStep) {
  const renderer = new WebGLRenderer({ alpha: true, antialias: true, powerPreference: 'low-power' });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 1.6));
  renderer.toneMapping = ACESFilmicToneMapping;
  renderer.toneMappingExposure = .93;

  const scene = new Scene();
  const camera = new PerspectiveCamera(32, 1, .1, 30);
  camera.position.set(.15, .35, 8.6);
  const room = new RoomEnvironment();
  const pmrem = new PMREMGenerator(renderer);
  const reflections = pmrem.fromScene(room, .035);
  scene.environment = reflections.texture;
  scene.environmentIntensity = 1.05;
  room.dispose();
  pmrem.dispose();

  const rim = new DirectionalLight('#93b8ff', 3.2);
  rim.position.set(-3, 2, 1);
  const key = new DirectionalLight('#fff1d9', 2.8);
  key.position.set(2, 3, 5);
  scene.add(key, rim, new HemisphereLight(new Color('#dde8ff'), new Color('#352720'), 1.6));
  const { assembly, bearing, fastener, machining } = createAssembly(scene);
  const preferences = matchMedia('(prefers-reduced-motion: reduce)');
  const start = performance.now();
  let visible = true;
  let pointerX = 0;
  let pointerY = 0;
  let frame;
  let currentPose = getStep();
  let lastRender = '';

  function render(time) {
    const reduced = preferences.matches;
    const elapsed = Math.max(0, (time - start) / 1000);
    const arrival = reduced ? 0 : Math.max(0, 1 - elapsed / 2.8) ** 3;
    currentPose = reduced ? getStep() : MathUtils.lerp(currentPose, getStep(), .065);
    const sweep = currentPose * .27;
    const x = -.34 - sweep + (reduced ? 0 : pointerY * .23) + arrival * .6;
    const y = -.47 + sweep + (reduced ? 0 : pointerX * .32) - arrival * 1.35;
    const z = -.35 + sweep * .7 + arrival * .55;
    assembly.rotation.set(x, y, z);
    assembly.position.y = -.08 - arrival * .35;
    bearing.position.z = .64 - currentPose * .22 + arrival * .55;
    fastener.position.z = 1.02 - currentPose * .44 + arrival * 1.15;
    fastener.rotation.z = currentPose * 2.6 - arrival * 4.6;
    rim.position.x = -3.8 + currentPose * 1.1 + arrival * 4.4;
    renderer.render(scene, camera);
  }

  function draw(time) {
    const pose = `${getStep()}:${pointerX}:${pointerY}:${preferences.matches}`;
    if (visible && !document.hidden &&
      (pose !== lastRender || Math.abs(currentPose - getStep()) > .001 ||
        (!preferences.matches && time - start < 2800))) {
      render(time);
      lastRender = pose;
    }
    frame = requestAnimationFrame(draw);
  }

  const resize = new ResizeObserver(([{ contentRect: { width, height } }]) => {
    if (!width || !height) return;
    camera.aspect = width / height;
    camera.position.z = camera.aspect < 1 ? 8.6 / camera.aspect : 8.6;
    camera.updateProjectionMatrix();
    renderer.setSize(width, height, false);
    render(performance.now());
    host.dataset.ready = 'true';
  });
  const observer = new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; });
  function point(event) {
    const bounds = host.getBoundingClientRect();
    pointerX = (event.clientX - bounds.left) / bounds.width - .5;
    pointerY = (event.clientY - bounds.top) / bounds.height - .5;
  }
  function center() { pointerX = pointerY = 0; }

  host.append(renderer.domElement);
  resize.observe(host);
  observer.observe(host);
  host.addEventListener('pointermove', point);
  host.addEventListener('pointerleave', center);
  frame = requestAnimationFrame(draw);

  return () => {
    cancelAnimationFrame(frame);
    resize.disconnect();
    observer.disconnect();
    host.removeEventListener('pointermove', point);
    host.removeEventListener('pointerleave', center);
    const geometries = new Set();
    const materials = new Set();
    scene.traverse((object) => {
      if (object.isMesh) {
        geometries.add(object.geometry);
        materials.add(object.material);
      }
    });
    geometries.forEach(geometry => geometry.dispose());
    materials.forEach(material => material.dispose());
    machining.dispose();
    reflections.dispose();
    renderer.dispose();
    renderer.domElement.remove();
    delete host.dataset.ready;
  };
}
