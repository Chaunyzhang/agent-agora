/**
 * WebGL 光球。一颗呼吸的光球，内部明暗旋转，外有一颗绕行的卫星。
 *
 * 只依赖绘制契约，不引入三维引擎。不排帧、不订阅事件，由宿主按时刻调用 draw。
 * 资源只有一个着色器程序和一个四顶点缓冲，释放时一并归还上下文。
 */
import type {
  DrawGl,
  EffectColors,
  EffectRenderer,
  EffectSurface,
  EffectViewport,
} from './contract.ts';

const VERTEX_SOURCE = `
attribute vec2 aPosition;
void main() {
  gl_Position = vec4(aPosition, 0.0, 1.0);
}
`;

const FRAGMENT_SOURCE = `
precision mediump float;
uniform vec2 uSize;
uniform float uTime;
uniform vec3 uAccent;
uniform vec3 uGlow;

void main() {
  vec2 p = (gl_FragCoord.xy - 0.5 * uSize) / uSize.y;
  float pulse = 0.5 + 0.5 * sin(uTime * 3.0);
  float radius = 0.27 + 0.05 * pulse;
  float dist = length(p);

  float body = 1.0 - smoothstep(radius - 0.05, radius, dist);
  float swirl = 0.5 + 0.5 * sin(atan(p.y, p.x + 0.0001) * 2.0 - uTime * 4.0 + dist * 9.0);
  vec3 orb = mix(uAccent, uGlow, swirl * 0.75);
  orb += vec3(0.35) * (1.0 - smoothstep(0.0, 0.12, length(p - vec2(-0.08, 0.09))));

  float halo = (0.32 + 0.22 * pulse) * exp(-10.0 * max(dist - radius, 0.0)) * (1.0 - body);

  float turn = uTime * 2.4;
  vec2 orbit = vec2(cos(turn) * 0.82, sin(turn) * 0.14);
  float moon = 1.0 - smoothstep(0.045, 0.085, length(p - orbit));
  moon *= 1.0 - step(0.0, sin(turn)) * body;

  float alpha = clamp(body + halo + moon, 0.0, 1.0);
  vec3 color = min(orb * body + uAccent * halo + uGlow * moon, vec3(1.0));
  gl_FragColor = vec4(color, alpha);
}
`;

/**
 * 着色器里三个角速度是 3.0、4.0、2.4，公共周期是 10π 秒。
 * 时间按这个周期回绕，长时间运行不损失浮点精度，回绕处画面连续。
 */
const LOOP_SECONDS = Math.PI * 10;

/** 两个三角形铺满区域。 */
const QUAD = [-1, -1, 1, -1, -1, 1, 1, 1];

interface Resources {
  readonly program: WebGLProgram;
  readonly buffer: WebGLBuffer;
  readonly position: number;
  readonly size: WebGLUniformLocation | null;
  readonly time: WebGLUniformLocation | null;
  readonly accent: WebGLUniformLocation | null;
  readonly glow: WebGLUniformLocation | null;
}

function toPixels(size: number, pixelRatio: number): number {
  return Math.max(1, Math.round(size * pixelRatio));
}

function compile(gl: DrawGl, type: number, source: string): WebGLShader {
  const shader = gl.createShader(type);
  if (shader === null) throw new Error('无法创建着色器');
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  const compiled: unknown = gl.getShaderParameter(shader, gl.COMPILE_STATUS);
  if (compiled !== true) {
    gl.deleteShader(shader);
    throw new Error('着色器编译失败');
  }
  return shader;
}

function build(gl: DrawGl): Resources {
  const vertex = compile(gl, gl.VERTEX_SHADER, VERTEX_SOURCE);
  let fragment: WebGLShader;
  try {
    fragment = compile(gl, gl.FRAGMENT_SHADER, FRAGMENT_SOURCE);
  } catch (error) {
    gl.deleteShader(vertex);
    throw error;
  }

  const program = gl.createProgram();
  if (program === null) {
    gl.deleteShader(vertex);
    gl.deleteShader(fragment);
    throw new Error('无法创建着色器程序');
  }
  gl.attachShader(program, vertex);
  gl.attachShader(program, fragment);
  gl.linkProgram(program);
  // 着色器已并入程序，标记删除后随程序一起释放。
  gl.deleteShader(vertex);
  gl.deleteShader(fragment);
  const linked: unknown = gl.getProgramParameter(program, gl.LINK_STATUS);
  if (linked !== true) {
    gl.deleteProgram(program);
    throw new Error('着色器链接失败');
  }

  const buffer = gl.createBuffer();
  if (buffer === null) {
    gl.deleteProgram(program);
    throw new Error('无法创建顶点缓冲');
  }
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(QUAD), gl.STATIC_DRAW);

  return {
    program,
    buffer,
    position: gl.getAttribLocation(program, 'aPosition'),
    size: gl.getUniformLocation(program, 'uSize'),
    time: gl.getUniformLocation(program, 'uTime'),
    accent: gl.getUniformLocation(program, 'uAccent'),
    glow: gl.getUniformLocation(program, 'uGlow'),
  };
}

function loseContext(gl: DrawGl): void {
  const extension = gl.getExtension('WEBGL_lose_context');
  if (extension !== null) extension.loseContext();
}

export function create(surface: EffectSurface): EffectRenderer {
  const { canvas } = surface;
  const gl: DrawGl | null = canvas.getContext('webgl', {
    alpha: true,
    antialias: false,
    depth: false,
    stencil: false,
    premultipliedAlpha: true,
    preserveDrawingBuffer: false,
    powerPreference: 'low-power',
  });
  if (gl === null) throw new Error('WebGL 上下文不可用');

  let viewport: EffectViewport = surface.viewport;
  let colors: EffectColors = surface.colors;
  let width = 1;
  let height = 1;
  let resources: Resources | null = null;

  function applySize(): void {
    width = toPixels(viewport.width, viewport.pixelRatio);
    height = toPixels(viewport.height, viewport.pixelRatio);
    canvas.width = width;
    canvas.height = height;
  }

  function wipe(context: DrawGl): void {
    context.viewport(0, 0, width, height);
    context.clearColor(0, 0, 0, 0);
    context.clear(context.COLOR_BUFFER_BIT);
  }

  applySize();
  try {
    resources = build(gl);
  } catch (error) {
    // 初始化失败也要归还上下文，不留给垃圾回收慢慢处理。
    loseContext(gl);
    throw error;
  }

  return {
    resize(next: EffectViewport): void {
      viewport = next;
      applySize();
    },
    recolor(next: EffectColors): void {
      colors = next;
    },
    draw(timeMs: number): void {
      const live = resources;
      if (live === null) return;
      wipe(gl);
      gl.useProgram(live.program);
      gl.bindBuffer(gl.ARRAY_BUFFER, live.buffer);
      gl.enableVertexAttribArray(live.position);
      gl.vertexAttribPointer(live.position, 2, gl.FLOAT, false, 0, 0);
      gl.uniform2f(live.size, width, height);
      gl.uniform1f(live.time, (timeMs / 1000) % LOOP_SECONDS);
      gl.uniform3f(live.accent, colors.accent[0], colors.accent[1], colors.accent[2]);
      gl.uniform3f(live.glow, colors.glow[0], colors.glow[1], colors.glow[2]);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    },
    clear(): void {
      wipe(gl);
    },
    restore(): void {
      // 丢失前的对象已随旧上下文失效，直接重建。
      resources = null;
      applySize();
      resources = build(gl);
    },
    dispose(): void {
      const live = resources;
      resources = null;
      if (live !== null) {
        gl.deleteBuffer(live.buffer);
        gl.deleteProgram(live.program);
      }
      loseContext(gl);
      canvas.width = 1;
      canvas.height = 1;
    },
  };
}
