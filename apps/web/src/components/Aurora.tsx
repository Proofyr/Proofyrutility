// The hero's light: a slow, domain-warped field of seal-blue and proof-green ribbons on pure black,
// pooled around the Proof Chamber and leaning toward the cursor. Rendered at reduced resolution
// (it is soft by nature), paused when off screen or in a hidden tab, and drawn once, still, under
// prefers-reduced-motion. Without WebGL the hero simply stays black.

import { useEffect, useRef } from 'react';

const VERT = `attribute vec2 p; void main(){ gl_Position = vec4(p, 0.0, 1.0); }`;

const FRAG = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif
uniform vec2 u_res;
uniform float u_t;
uniform vec2 u_m;
uniform vec2 u_focus;
uniform vec3 u_a;
uniform vec3 u_b;
uniform float u_fade;

// sin-free hash: the classic sin() hash overflows to NaN on GPUs that run mediump as fp16 (renders white)
float hash(vec2 p){ vec3 p3 = fract(vec3(p.xyx) * 0.1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }
float noise(vec2 p){
  vec2 i = floor(p), f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x), mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x), u.y);
}
float fbm(vec2 p){
  float v = 0.0, a = 0.5;
  mat2 r = mat2(0.8, -0.6, 0.6, 0.8);
  for (int i = 0; i < 5; i++){ v += a * noise(p); p = r * p * 2.03; a *= 0.5; }
  return v;
}
void main(){
  vec2 uv = gl_FragCoord.xy / u_res;
  vec2 p = (gl_FragCoord.xy - 0.5 * u_res) / u_res.y;
  float t = u_t * 0.035;
  vec2 q = vec2(fbm(p * 1.5 + vec2(0.0, t)), fbm(p * 1.5 + vec2(5.2, -t)));
  vec2 r = vec2(fbm(p * 1.9 + 3.2 * q + vec2(1.7, 9.2) + 1.4 * t + u_m * 0.25), fbm(p * 1.9 + 3.2 * q + vec2(8.3, 2.8) - t));
  float f = fbm(p * 1.3 + 2.6 * r);

  float body = smoothstep(0.5, 0.98, f);
  float veins = pow(1.0 - abs(sin(f * 11.0 + t * 2.4)), 10.0) * smoothstep(0.32, 0.82, f);
  vec3 col = mix(u_a, u_b, clamp(r.x * 1.6 - 0.35, 0.0, 1.0)) * (body * 0.62 + veins * 0.42);

  vec2 d = (uv - u_focus - u_m * vec2(0.05, 0.04)) * vec2(1.0, u_res.y / u_res.x * 1.35);
  float glow = exp(-5.5 * dot(d, d) * 4.0);
  col *= 0.16 + 1.25 * glow;
  col += u_a * 0.05 * glow;
  col = max(mix(vec3(dot(col, vec3(0.3333))), col, 1.7), 0.0);

  // fall to pure black at the bottom edge and under the headline
  col *= smoothstep(0.0, 0.42, uv.y) * mix(1.0, smoothstep(-0.05, 0.62, uv.x), u_fade);
  gl_FragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}`;

const hex = (h: string): [number, number, number] => {
  const n = parseInt(h.replace('#', ''), 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
};

/** `focus` pins where the light pools (0..1 from the bottom-left); without it the hero layout decides. */
export function Aurora({ className, focus }: { className?: string; focus?: [number, number] }) {
  const ref = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const cv = ref.current;
    if (!cv) return;
    const gl = cv.getContext('webgl', { antialias: false, alpha: false, powerPreference: 'low-power', preserveDrawingBuffer: false });
    if (!gl || gl.isContextLost()) return;
    // a lost context paints the canvas white; fall back to the plain black hero instead
    const onLost = () => cv.classList.remove('on');
    cv.addEventListener('webglcontextlost', onLost);

    const compile = (type: number, src: string) => {
      const s = gl.createShader(type)!;
      gl.shaderSource(s, src);
      gl.compileShader(s);
      return gl.getShaderParameter(s, gl.COMPILE_STATUS) ? s : null;
    };
    const vs = compile(gl.VERTEX_SHADER, VERT);
    const fs = compile(gl.FRAGMENT_SHADER, FRAG);
    if (!vs || !fs) return;
    const prog = gl.createProgram()!;
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) return;
    gl.useProgram(prog);

    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(prog, 'p');
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);

    const u = (n: string) => gl.getUniformLocation(prog, n);
    const uRes = u('u_res');
    const uT = u('u_t');
    const uM = u('u_m');
    const uFocus = u('u_focus');
    const uFade = u('u_fade');
    const css = getComputedStyle(document.documentElement);
    gl.uniform3fv(u('u_a'), hex(css.getPropertyValue('--seal').trim() || '#34b7dd'));
    gl.uniform3fv(u('u_b'), hex(css.getPropertyValue('--proof').trim() || '#34dd9f'));

    const SCALE = 0.5;
    const resize = () => {
      const r = cv.getBoundingClientRect();
      const wide = r.width > 900;
      cv.width = Math.max(1, Math.round(r.width * SCALE));
      cv.height = Math.max(1, Math.round(r.height * SCALE));
      gl.viewport(0, 0, cv.width, cv.height);
      gl.uniform2f(uRes, cv.width, cv.height);
      // the chamber sits right of the headline on wide screens, below it on narrow ones
      if (focus) {
        gl.uniform2f(uFocus, focus[0], focus[1]);
        gl.uniform1f(uFade, 1);
      } else {
        gl.uniform2f(uFocus, wide ? 0.74 : 0.5, wide ? 0.58 : 0.3);
        gl.uniform1f(uFade, wide ? 1 : 0);
      }
    };
    resize();
    const ro = new ResizeObserver(resize);
    ro.observe(cv);

    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    let mx = 0;
    let my = 0;
    let tmx = 0;
    let tmy = 0;
    const onMove = (e: PointerEvent) => {
      tmx = (e.clientX / window.innerWidth) * 2 - 1;
      tmy = -((e.clientY / window.innerHeight) * 2 - 1);
    };
    window.addEventListener('pointermove', onMove, { passive: true });

    let raf = 0;
    let visible = true;
    const t0 = performance.now() - 40_000; // start mid-flow, never on the first, flattest frame
    const draw = (now: number) => {
      mx += (tmx - mx) * 0.03;
      my += (tmy - my) * 0.03;
      gl.uniform1f(uT, (now - t0) / 1000);
      gl.uniform2f(uM, mx, my);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      raf = !reduce && visible && !document.hidden ? requestAnimationFrame(draw) : 0;
    };
    const kick = () => {
      if (!raf && visible && !document.hidden) raf = requestAnimationFrame(draw);
    };
    const io = new IntersectionObserver(([e]) => {
      visible = !!e?.isIntersecting;
      kick();
    });
    io.observe(cv);
    document.addEventListener('visibilitychange', kick);
    raf = requestAnimationFrame(draw);
    requestAnimationFrame(() => cv.classList.add('on'));

    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      io.disconnect();
      window.removeEventListener('pointermove', onMove);
      document.removeEventListener('visibilitychange', kick);
      cv.removeEventListener('webglcontextlost', onLost);
      // no loseContext() here: a remount reuses this canvas and would get the dead context back
    };
  }, []);

  return <canvas ref={ref} className={`aurora${className ? ` ${className}` : ''}`} aria-hidden="true" />;
}
