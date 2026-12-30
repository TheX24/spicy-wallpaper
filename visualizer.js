"use strict";

// ---------------------------------------------------------------------------
// NCS-style particle sphere.
//
// Ported from Konsl's spicetify-visualizer (https://github.com/Konsl/spicetify-visualizer):
// src/components/renderer/NCSVisualizer.tsx, src/shaders/ncs-visualizer/*, src/math.ts.
// MIT License, Copyright (c) 2026 Konsl. Full text in vendor/KONSL_VISUALIZER_LICENSE.
//
// Changes from the original: plain WebGL2 instead of React; the playback position comes
// from sync.js (already latency-corrected by the aligner); with no analysis it runs off
// Wallpaper Engine's live spectrum; the seed is per song instead of analysis meta.timestamp.
// ---------------------------------------------------------------------------

(function (root) {
  const QUAD_VERT = `#version 300 es
in vec2 inPosition;
out vec2 fragUV;
void main() {
    gl_Position = vec4(inPosition, 0.0, 1.0);
    fragUV = (inPosition + 1.0) / 2.0;
}
`;

  const PARTICLE_FRAG = `#version 300 es
precision highp float;

uniform float uNoiseOffset;
uniform float uAmplitude;
uniform int uSeed;

uniform float uDotSpacing;
uniform float uDotOffset;

uniform float uSphereRadius;
uniform float uFeather;

uniform float uNoiseFrequency;
uniform float uNoiseAmplitude;

in vec2 fragUV;
out vec2 outColor;

// https://github.com/Auburn/FastNoiseLite

const float GAIN = 0.5;
const float LACUNARITY = 1.5;
const float FRACTAL_BOUNDING = 1.0 / 1.75;

const ivec3 PRIMES = ivec3(501125321, 1136930381, 1720413743);

const float GRADIENTS_3D[] = float[](
    0., 1., 1., 0.,  0.,-1., 1., 0.,  0., 1.,-1., 0.,  0.,-1.,-1., 0.,
    1., 0., 1., 0., -1., 0., 1., 0.,  1., 0.,-1., 0., -1., 0.,-1., 0.,
    1., 1., 0., 0., -1., 1., 0., 0.,  1.,-1., 0., 0., -1.,-1., 0., 0.,
    0., 1., 1., 0.,  0.,-1., 1., 0.,  0., 1.,-1., 0.,  0.,-1.,-1., 0.,
    1., 0., 1., 0., -1., 0., 1., 0.,  1., 0.,-1., 0., -1., 0.,-1., 0.,
    1., 1., 0., 0., -1., 1., 0., 0.,  1.,-1., 0., 0., -1.,-1., 0., 0.,
    0., 1., 1., 0.,  0.,-1., 1., 0.,  0., 1.,-1., 0.,  0.,-1.,-1., 0.,
    1., 0., 1., 0., -1., 0., 1., 0.,  1., 0.,-1., 0., -1., 0.,-1., 0.,
    1., 1., 0., 0., -1., 1., 0., 0.,  1.,-1., 0., 0., -1.,-1., 0., 0.,
    0., 1., 1., 0.,  0.,-1., 1., 0.,  0., 1.,-1., 0.,  0.,-1.,-1., 0.,
    1., 0., 1., 0., -1., 0., 1., 0.,  1., 0.,-1., 0., -1., 0.,-1., 0.,
    1., 1., 0., 0., -1., 1., 0., 0.,  1.,-1., 0., 0., -1.,-1., 0., 0.,
    0., 1., 1., 0.,  0.,-1., 1., 0.,  0., 1.,-1., 0.,  0.,-1.,-1., 0.,
    1., 0., 1., 0., -1., 0., 1., 0.,  1., 0.,-1., 0., -1., 0.,-1., 0.,
    1., 1., 0., 0., -1., 1., 0., 0.,  1.,-1., 0., 0., -1.,-1., 0., 0.,
    1., 1., 0., 0.,  0.,-1., 1., 0., -1., 1., 0., 0.,  0.,-1.,-1., 0.
);

float smootherStep(float t) {
    return t * t * t * (t * (t * 6.0 - 15.0) + 10.0);
}
vec3 smootherStep(vec3 coord) {
    return vec3(smootherStep(coord.x), smootherStep(coord.y), smootherStep(coord.z));
}

int hash(int seed, ivec3 primed) {
    return (seed ^ primed.x ^ primed.y ^ primed.z) * 0x27d4eb2d;
}

float gradCoord(int seed, ivec3 primed, vec3 d) {
    int hash = hash(seed, primed);
    hash ^= hash >> 15;
    hash &= 63 << 2;
    return d.x * GRADIENTS_3D[hash] + d.y * GRADIENTS_3D[hash | 1] + d.z * GRADIENTS_3D[hash | 2];
}

float perlinSingle(int seed, vec3 coord) {
    ivec3 coord0 = ivec3(floor(coord));
    vec3 d0 = coord - vec3(coord0);
    vec3 d1 = d0 - 1.0;
    vec3 s = smootherStep(d0);
    coord0 *= PRIMES;
    ivec3 coord1 = coord0 + PRIMES;
    float xf00 = mix(gradCoord(seed, coord0, d0), gradCoord(seed, ivec3(coord1.x, coord0.yz), vec3(d1.x, d0.yz)), s.x);
    float xf10 = mix(gradCoord(seed, ivec3(coord0.x, coord1.y, coord0.z), vec3(d0.x, d1.y, d0.z)), gradCoord(seed, ivec3(coord1.xy, coord0.z), vec3(d1.xy, d0.z)), s.x);
    float xf01 = mix(gradCoord(seed, ivec3(coord0.xy, coord1.z), vec3(d0.xy, d1.z)), gradCoord(seed, ivec3(coord1.x, coord0.y, coord1.z), vec3(d1.x, d0.y, d1.z)), s.x);
    float xf11 = mix(gradCoord(seed, ivec3(coord0.x, coord1.yz), vec3(d0.x, d1.yz)), gradCoord(seed, coord1, d1), s.x);
    float yf0 = mix(xf00, xf10, s.y);
    float yf1 = mix(xf01, xf11, s.y);
    return mix(yf0, yf1, s.z) * 0.964921414852142333984375;
}

float fractalNoise(vec3 coord) {
    return perlinSingle(uSeed, coord) * FRACTAL_BOUNDING
        + perlinSingle(uSeed + 1, coord * LACUNARITY) * FRACTAL_BOUNDING * GAIN
        + perlinSingle(uSeed + 2, coord * LACUNARITY * LACUNARITY) * FRACTAL_BOUNDING * GAIN * GAIN;
}

void main() {
    float noise = fractalNoise(vec3(fragUV * uNoiseFrequency, uNoiseOffset)) * uNoiseAmplitude;
    vec3 dotCenter = vec3(fragUV * uDotSpacing + uDotOffset + noise, (noise + 0.5 * uNoiseAmplitude) * uAmplitude * 0.4);

    float distanceFromCenter = length(dotCenter);
    dotCenter /= distanceFromCenter;
    distanceFromCenter = min(uSphereRadius, distanceFromCenter);
    dotCenter *= distanceFromCenter;

    float featherRadius = uSphereRadius - uFeather;
    float featherStrength = 1.0 - clamp((distanceFromCenter - featherRadius) / uFeather, 0.0, 1.0);
    dotCenter *= featherStrength * (uSphereRadius / distanceFromCenter - 1.0) + 1.0;

    dotCenter.y *= -1.0;
    outColor = dotCenter.xy;
}
`;

  const DOT_VERT = `#version 300 es
uniform int uDotCount;
uniform float uDotRadius;
uniform float uDotRadiusPX;
uniform sampler2D uParticleTexture;
in vec2 inPosition;
out vec2 fragUV;
out float fragDotRadiusPX;
void main() {
    ivec2 dotIndex = ivec2(gl_InstanceID % uDotCount, gl_InstanceID / uDotCount);
    vec2 dotCenter = texelFetch(uParticleTexture, dotIndex, 0).xy;
    gl_Position = vec4(dotCenter + inPosition * uDotRadius * (1.0 + 1.0 / uDotRadiusPX), 0.0, 1.0);
    fragUV = inPosition;
    fragDotRadiusPX = uDotRadiusPX + 1.0;
}
`;

  const DOT_FRAG = `#version 300 es
precision highp float;
in vec2 fragUV;
in float fragDotRadiusPX;
out float outColor;
void main() {
    outColor = clamp((1.0 - length(fragUV)) * fragDotRadiusPX, 0.0, 1.0);
}
`;

  // https://developer.nvidia.com/gpugems/gpugems3/part-vi-gpu-computing/chapter-40-incremental-computation-gaussian
  const BLUR_VERT = `#version 300 es
uniform float uBlurRadius;
uniform vec2 uBlurDirection;
in vec2 inPosition;
out vec2 fragUV;
flat out vec2 fragBlurDirection;
flat out int fragSupport;
flat out vec3 fragGaussCoefficients;

float calculateGaussianTotal(int support, vec3 fragGaussCoefficients) {
    float total = fragGaussCoefficients.x;
    for (int i = 1; i < support; i++) {
        fragGaussCoefficients.xy *= fragGaussCoefficients.yz;
        total += 2.0 * fragGaussCoefficients.x;
    }
    return total;
}

void main() {
    fragSupport = int(ceil(1.5 * uBlurRadius)) * 2;
    fragGaussCoefficients = vec3(1.0 / (sqrt(2.0 * 3.14159265) * uBlurRadius), exp(-0.5 / (uBlurRadius * uBlurRadius)), 0.0);
    fragGaussCoefficients.z = fragGaussCoefficients.y * fragGaussCoefficients.y;
    fragGaussCoefficients.x /= calculateGaussianTotal(fragSupport, fragGaussCoefficients);
    gl_Position = vec4(inPosition, 0.0, 1.0);
    fragUV = (inPosition + 1.0) / 2.0;
    fragBlurDirection = uBlurDirection;
}
`;

  const BLUR_FRAG = `#version 300 es
precision highp float;
uniform sampler2D uInputTexture;
in vec2 fragUV;
flat in vec2 fragBlurDirection;
flat in int fragSupport;
flat in vec3 fragGaussCoefficients;
out float outColor;
void main() {
    vec3 gaussCoefficients = fragGaussCoefficients;
    outColor = gaussCoefficients.x * texture(uInputTexture, fragUV).r;
    for (int i = 1; i < fragSupport; i += 2) {
        gaussCoefficients.xy *= gaussCoefficients.yz;
        float coefficientSum = gaussCoefficients.x;
        gaussCoefficients.xy *= gaussCoefficients.yz;
        coefficientSum += gaussCoefficients.x;
        float pixelRatio = gaussCoefficients.x / coefficientSum;
        vec2 offset = (float(i) + pixelRatio) * fragBlurDirection;
        outColor += coefficientSum * (texture(uInputTexture, fragUV + offset).r + texture(uInputTexture, fragUV - offset).r);
    }
}
`;

  const FINALIZE_FRAG = `#version 300 es
precision highp float;
uniform vec3 uOutputColor;
uniform sampler2D uBlurredTexture;
uniform sampler2D uOriginalTexture;
in vec2 fragUV;
out vec4 outColor;
void main() {
    float value = max(texture(uBlurredTexture, fragUV).r, texture(uOriginalTexture, fragUV).r);
    outColor = vec4(uOutputColor * value, value);
}
`;

  // ---- math.ts ----------------------------------------------------------------

  const decibelsToAmplitude = (db) => Math.min(Math.max(Math.pow(10, db / 20), 0), 1);
  const mapLinear = (v, iMin, iMax, oMin, oMax) => ((v - iMin) / (iMax - iMin)) * (oMax - oMin) + oMin;
  const integrateLinearSegment = (p1, p2) => -0.5 * (p1.x - p2.x) * (p1.y + p2.y);

  function binarySearchIndex(curve, position) {
    let lo = 0, hi = curve.length;
    while (hi - lo > 1) {
      const mid = (hi + lo) >> 1;
      if (curve[mid].x <= position) lo = mid;
      else hi = mid;
    }
    return lo;
  }

  function sampleAmplitudeMovingAverage(curve, position, windowSize) {
    const start = position - windowSize / 2, end = position + windowSize / 2;
    const si = binarySearchIndex(curve, start), ei = binarySearchIndex(curve, end);
    if (si === ei) {
      const p1 = curve[si];
      if (si > curve.length - 2) return p1.y;
      const p2 = curve[si + 1];
      return (mapLinear(start, p1.x, p2.x, p1.y, p2.y) + mapLinear(end, p1.x, p2.x, p1.y, p2.y)) / 2;
    }
    let p1 = curve[si], p2 = curve[si + 1];
    let integral = integrateLinearSegment({ x: start, y: mapLinear(start, p1.x, p2.x, p1.y, p2.y) }, p2);
    for (let i = si + 1; i < ei; i++) {
      p1 = p2;
      p2 = curve[i + 1];
      integral += integrateLinearSegment(p1, p2);
    }
    p1 = p2;
    if (ei > curve.length - 2) {
      integral += p1.y * (end - p1.x);
    } else {
      p2 = curve[ei + 1];
      integral += integrateLinearSegment(p1, { x: end, y: mapLinear(end, p1.x, p2.x, p1.y, p2.y) });
    }
    return integral / windowSize;
  }

  function sampleAccumulatedIntegral(curve, position) {
    const i = binarySearchIndex(curve, position);
    const p1 = curve[i];
    if (i + 1 >= curve.length) return (p1.acc ?? 0) + p1.y * (position - p1.x);
    const p2 = curve[i + 1];
    return (p1.acc ?? 0) + integrateLinearSegment(p1, { x: position, y: mapLinear(position, p1.x, p2.x, p1.y, p2.y) });
  }

  // Segment loudness as a piecewise-linear amplitude curve, with running integrals so the
  // noise can travel further through loud passages.
  function amplitudeCurve(analysis) {
    const segs = analysis?.segments;
    if (!segs?.length) return [{ x: 0, y: 0, acc: 0 }];
    const curve = segs.flatMap((s) => s.loudness_max_time
      ? [{ x: s.start, y: decibelsToAmplitude(s.loudness_start) },
         { x: s.start + s.loudness_max_time, y: decibelsToAmplitude(s.loudness_max) }]
      : [{ x: s.start, y: decibelsToAmplitude(s.loudness_start) }]);
    curve[0].acc = 0;
    for (let i = 1; i < curve.length; i++) curve[i].acc = curve[i - 1].acc + integrateLinearSegment(curve[i - 1], curve[i]);
    const last = segs[segs.length - 1];
    // The compact analysis drops loudness_end; the last segment's start loudness is close enough.
    curve.push({ x: last.start + last.duration, y: decibelsToAmplitude(last.loudness_end ?? last.loudness_start),
      acc: curve[curve.length - 1].acc });
    return curve;
  }

  // ---- renderer -----------------------------------------------------------------

  const DOT_COUNT = 322;

  class NCSVisualizer {
    constructor(canvas) {
      this.canvas = canvas;
      const gl = canvas.getContext("webgl2", { premultipliedAlpha: true, antialias: false, depth: false });
      if (!gl) throw new Error("WebGL2 is not supported");
      if (!gl.getExtension("EXT_color_buffer_float")) throw new Error("Rendering to float textures is not supported");
      this.gl = gl;

      this.particle = this.program(QUAD_VERT, PARTICLE_FRAG);
      this.dot = this.program(DOT_VERT, DOT_FRAG);
      this.blur = this.program(BLUR_VERT, BLUR_FRAG);
      this.finalize = this.program(QUAD_VERT, FINALIZE_FRAG);

      this.particleFB = this.framebuffer(gl.NEAREST);
      this.dotFB = this.framebuffer(gl.NEAREST);
      this.blurXFB = this.framebuffer(gl.LINEAR);
      this.blurYFB = this.framebuffer(gl.NEAREST);
      gl.bindTexture(gl.TEXTURE_2D, this.particleFB.texture);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RG32F, DOT_COUNT, DOT_COUNT, 0, gl.RG, gl.FLOAT, null);

      this.quad = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, this.quad);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, -1, 1, 1, 1, 1, -1]), gl.STATIC_DRAW);
      gl.blendEquation(gl.MAX);

      this.size = 0;
      this.curve = null;
      this.seed = 0;
      this.color = [0x53 / 255, 0x53 / 255, 0x53 / 255]; // Konsl's DEFAULT_COLOR
      // Live-audio mode state
      this.liveAmp = 0;
      this.liveOffset = 0;
      this.lastAmplitude = 0;
    }

    program(vs, fs) {
      const gl = this.gl;
      const compile = (type, src) => {
        const s = gl.createShader(type);
        gl.shaderSource(s, src);
        gl.compileShader(s);
        if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(`shader: ${gl.getShaderInfoLog(s)}`);
        return s;
      };
      const p = gl.createProgram();
      gl.attachShader(p, compile(gl.VERTEX_SHADER, vs));
      gl.attachShader(p, compile(gl.FRAGMENT_SHADER, fs));
      gl.linkProgram(p);
      if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(`link: ${gl.getProgramInfoLog(p)}`);
      const u = {};
      const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
      for (let i = 0; i < n; i++) {
        const name = gl.getActiveUniform(p, i).name;
        u[name] = gl.getUniformLocation(p, name);
      }
      return { p, u, pos: gl.getAttribLocation(p, "inPosition") };
    }

    framebuffer(filter) {
      const gl = this.gl;
      const framebuffer = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
      const texture = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
      return { framebuffer, texture };
    }

    /** Square canvas of `px` device pixels. */
    resize(px) {
      const gl = this.gl;
      px = Math.max(16, Math.round(px));
      if (px === this.size) return;
      this.size = this.canvas.width = this.canvas.height = px;
      for (const fb of [this.dotFB, this.blurXFB, this.blurYFB]) {
        gl.bindTexture(gl.TEXTURE_2D, fb.texture);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, px, px, 0, gl.RED, gl.UNSIGNED_BYTE, null);
      }
    }

    setAnalysis(analysis, seed) {
      this.curve = analysis ? amplitudeCurve(analysis) : null;
      this.seed = seed | 0;
    }

    setColor(rgb) { this.color = rgb; }

    /**
     * @param {number|null} progress song position in seconds (analysis mode), or null for live mode
     * @param {number} dt seconds since the last frame (live mode)
     * @param {number} live live loudness 0..1 (live mode)
     */
    render(progress, dt, live) {
      let noiseOffset, amplitude;
      if (this.curve && progress != null) {
        noiseOffset = (0.5 * progress + sampleAccumulatedIntegral(this.curve, progress)) * 75 * 0.01;
        amplitude = sampleAmplitudeMovingAverage(this.curve, progress, 0.15);
      } else {
        // Same shape as above, integrated as we go: the 0.15 s moving average becomes an EMA.
        this.liveAmp += (live - this.liveAmp) * Math.min(1, dt / 0.075);
        this.liveOffset += (0.5 + this.liveAmp) * dt * 75 * 0.01;
        noiseOffset = this.liveOffset;
        amplitude = this.liveAmp;
      }
      this.lastAmplitude = amplitude;
      this.draw(noiseOffset, amplitude);
    }

    draw(noiseOffset, amplitude) {
      if (this.canvas.hidden) return;
      const gl = this.gl, size = this.size;
      const dotRadius = 0.9 / DOT_COUNT;
      const quad = (prog) => {
        gl.bindBuffer(gl.ARRAY_BUFFER, this.quad);
        gl.enableVertexAttribArray(prog.pos);
        gl.vertexAttribPointer(prog.pos, 2, gl.FLOAT, false, 0, 0);
      };

      // particle positions
      gl.disable(gl.BLEND);
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.particleFB.framebuffer);
      gl.viewport(0, 0, DOT_COUNT, DOT_COUNT);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      let P = this.particle;
      gl.useProgram(P.p);
      gl.uniform1f(P.u.uNoiseOffset, noiseOffset);
      gl.uniform1f(P.u.uAmplitude, amplitude);
      gl.uniform1i(P.u.uSeed, this.seed);
      gl.uniform1f(P.u.uDotSpacing, 0.9);
      gl.uniform1f(P.u.uDotOffset, -0.9 / 2);
      gl.uniform1f(P.u.uSphereRadius, mapLinear(amplitude, 0, 1, 0.75 * 0.9, 0.9));
      gl.uniform1f(P.u.uFeather, Math.pow(amplitude + 3, 2) * (45 / 1568));
      gl.uniform1f(P.u.uNoiseFrequency, 4);
      gl.uniform1f(P.u.uNoiseAmplitude, 0.32 * 0.9);
      quad(P);
      gl.drawArrays(gl.TRIANGLE_FAN, 0, 4);

      // dots
      gl.enable(gl.BLEND);
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.dotFB.framebuffer);
      gl.viewport(0, 0, size, size);
      gl.clear(gl.COLOR_BUFFER_BIT);
      P = this.dot;
      gl.useProgram(P.p);
      gl.uniform1i(P.u.uDotCount, DOT_COUNT);
      gl.uniform1f(P.u.uDotRadius, dotRadius);
      gl.uniform1f(P.u.uDotRadiusPX, dotRadius * 0.5 * size);
      gl.uniform1i(P.u.uParticleTexture, 0);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.particleFB.texture);
      quad(P);
      gl.drawArraysInstanced(gl.TRIANGLE_FAN, 0, 4, DOT_COUNT * DOT_COUNT);

      // blur X, then Y
      P = this.blur;
      gl.useProgram(P.p);
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.blurXFB.framebuffer);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.uniform1f(P.u.uBlurRadius, 0.01 * size);
      gl.uniform2f(P.u.uBlurDirection, 1 / size, 0);
      gl.uniform1i(P.u.uInputTexture, 0);
      gl.bindTexture(gl.TEXTURE_2D, this.dotFB.texture);
      quad(P);
      gl.drawArrays(gl.TRIANGLE_FAN, 0, 4);

      gl.bindFramebuffer(gl.FRAMEBUFFER, this.blurYFB.framebuffer);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.uniform2f(P.u.uBlurDirection, 0, 1 / size);
      gl.bindTexture(gl.TEXTURE_2D, this.blurXFB.texture);
      gl.drawArrays(gl.TRIANGLE_FAN, 0, 4);

      // combine blurred and original, tinted
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.clear(gl.COLOR_BUFFER_BIT);
      P = this.finalize;
      gl.useProgram(P.p);
      gl.uniform3f(P.u.uOutputColor, ...this.color);
      gl.uniform1i(P.u.uBlurredTexture, 0);
      gl.uniform1i(P.u.uOriginalTexture, 1);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.blurYFB.texture);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, this.dotFB.texture);
      quad(P);
      gl.drawArrays(gl.TRIANGLE_FAN, 0, 4);
      gl.activeTexture(gl.TEXTURE0);
    }

    dispose() {
      this.gl.getExtension("WEBGL_lose_context")?.loseContext();
    }
  }

  root.SLVisualizer = { NCSVisualizer, amplitudeCurve };
})(typeof window !== "undefined" ? window : globalThis);
