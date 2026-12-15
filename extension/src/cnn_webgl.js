// Pure offline WebGL2 RGBA32F GPU CNN runner for Portau CardClassifier.
// Fuses conv -> silu and conv -> add -> silu into 9 shader passes and keeps final linear+softmax on CPU.

const VERT_SRC = `#version 300 es
precision highp float;
const vec2 POS[3] = vec2[3](vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
void main() {
  gl_Position = vec4(POS[gl_VertexID], 0.0, 1.0);
}`;

function buildConvFragSrc(inCG, kH, kW) {
  return `#version 300 es
precision highp float;
precision highp int;
uniform sampler2D uX;
uniform sampler2D uW;
uniform sampler2D uBias;
uniform sampler2D uRes;
uniform ivec2 uInSize;
uniform ivec2 uStride;
uniform ivec2 uPad;
uniform int uOutH;
uniform int uOutCG;
uniform int uHasRes;
uniform int uApplySiLU;
out vec4 outColor;

void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  int ox = p.x / uOutCG;
  int ocg = p.x - ox * uOutCG;
  int b = p.y / uOutH;
  int oy = p.y - b * uOutH;
  int inBaseY = b * uInSize.y;

  vec4 acc = texelFetch(uBias, ivec2(ocg, 0), 0);
  int wX = 0;
  for (int icg = 0; icg < ${inCG}; icg++) {
    for (int ky = 0; ky < ${kH}; ky++) {
      int iy = oy * uStride.y - uPad.y + ky;
      bool yOk = (iy >= 0 && iy < uInSize.y);
      for (int kx = 0; kx < ${kW}; kx++) {
        if (yOk) {
          int ix = ox * uStride.x - uPad.x + kx;
          if (ix >= 0 && ix < uInSize.x) {
            vec4 xv = texelFetch(uX, ivec2(ix * ${inCG} + icg, inBaseY + iy), 0);
            acc.r += dot(xv, texelFetch(uW, ivec2(wX,     ocg), 0));
            acc.g += dot(xv, texelFetch(uW, ivec2(wX + 1, ocg), 0));
            acc.b += dot(xv, texelFetch(uW, ivec2(wX + 2, ocg), 0));
            acc.a += dot(xv, texelFetch(uW, ivec2(wX + 3, ocg), 0));
          }
        }
        wX += 4;
      }
    }
  }
  if (uHasRes == 1) {
    acc += texelFetch(uRes, p, 0);
  }
  if (uApplySiLU == 1) {
    vec4 clamped = clamp(acc, -40.0, 40.0);
    acc = acc / (vec4(1.0) + exp(-clamped));
  }
  outColor = acc;
}`;
}

function compileShader(gl, type, src) {
  const sh = gl.createShader(type);
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(sh);
    gl.deleteShader(sh);
    throw new Error(`WebGL2 shader compile error: ${log}`);
  }
  return sh;
}

function createProgram(gl, vertShader, fragSrc) {
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fragSrc);
  const prog = gl.createProgram();
  gl.attachShader(prog, vertShader);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(prog);
    gl.deleteProgram(prog);
    throw new Error(`WebGL2 program link error: ${log}`);
  }
  return prog;
}

function createFloatTexture(gl, width, height, data = null) {
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, width, height, 0, gl.RGBA, gl.FLOAT, data);
  return tex;
}

function packWeightTexture(wData, outC, inC, kH, kW) {
  const inCG = Math.ceil(inC / 4);
  const outCG = Math.ceil(outC / 4);
  const texW = inCG * kH * kW * 4;
  const texH = outCG;
  const buf = new Float32Array(texW * texH * 4);
  for (let ocg = 0; ocg < outCG; ocg++) {
    for (let icg = 0; icg < inCG; icg++) {
      for (let ky = 0; ky < kH; ky++) {
        for (let kx = 0; kx < kW; kx++) {
          const baseTx = ((icg * kH + ky) * kW + kx) * 4;
          for (let ko = 0; ko < 4; ko++) {
            const oc = ocg * 4 + ko;
            if (oc >= outC) continue;
            const dst = (ocg * texW + baseTx + ko) * 4;
            for (let ki = 0; ki < 4; ki++) {
              const ic = icg * 4 + ki;
              if (ic >= inC) continue;
              const srcIdx = ((oc * inC + ic) * kH + ky) * kW + kx;
              buf[dst + ki] = wData[srcIdx];
            }
          }
        }
      }
    }
  }
  return { buf, texW, texH, inCG, outCG };
}

function packBiasTexture(bData, outC) {
  const outCG = Math.ceil(outC / 4);
  const buf = new Float32Array(outCG * 4);
  for (let oc = 0; oc < outC; oc++) buf[oc] = bData[oc];
  return { buf, outCG };
}

function packInputBatch(batchData, B, inC, H, W) {
  const inCG = Math.ceil(inC / 4);
  const plane = H * W;
  const texW = W * inCG;
  const texH = H * B;
  const buf = new Float32Array(texW * texH * 4);
  for (let b = 0; b < B; b++) {
    const inBaseB = b * inC * plane;
    for (let y = 0; y < H; y++) {
      const rowOff = y * W;
      const texRowBase = (b * H + y) * texW;
      for (let x = 0; x < W; x++) {
        const px = rowOff + x;
        for (let cg = 0; cg < inCG; cg++) {
          const dst = (texRowBase + x * inCG + cg) * 4;
          for (let k = 0; k < 4; k++) {
            const ic = cg * 4 + k;
            if (ic < inC) {
              buf[dst + k] = batchData[inBaseB + ic * plane + px];
            }
          }
        }
      }
    }
  }
  return { buf, texW, texH };
}

function unpackOutputBatch(rgbaBuf, outC, H, W, B) {
  const outCG = Math.ceil(outC / 4);
  const texW = W * outCG;
  const plane = H * W;
  const out = new Float32Array(B * outC * plane);
  for (let b = 0; b < B; b++) {
    const outBaseB = b * outC * plane;
    for (let y = 0; y < H; y++) {
      const rowOff = y * W;
      const texRowBase = (b * H + y) * texW;
      for (let x = 0; x < W; x++) {
        const px = rowOff + x;
        for (let cg = 0; cg < outCG; cg++) {
          const src = (texRowBase + x * outCG + cg) * 4;
          for (let k = 0; k < 4; k++) {
            const oc = cg * 4 + k;
            if (oc < outC) {
              out[outBaseB + oc * plane + px] = rgbaBuf[src + k];
            }
          }
        }
      }
    }
  }
  return out;
}

function compilePasses(model) {
  const ops = model.ops;
  const passes = [];
  const shapes = new Map();
  const inC = model.input === "input" ? 3 : 3;
  shapes.set(model.input, { C: inC, H: model.patchHeight, W: model.patchWidth });

  let tailStart = ops.length;
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    if (op.op === "conv") {
      const inSh = shapes.get(op.x);
      const [outC, _, kH, kW] = op.w.shape;
      const outH = Math.floor((inSh.H + op.padT * 2 - kH) / op.strideH) + 1;
      const outW = Math.floor((inSh.W + op.padL * 2 - kW) / op.strideW) + 1;

      let outName = op.out;
      let resName = null;
      let applySiLU = false;
      if (i + 1 < ops.length && ops[i + 1].op === "add" && (ops[i + 1].x === outName || ops[i + 1].y === outName)) {
        const addOp = ops[++i];
        resName = addOp.x === outName ? addOp.y : addOp.x;
        outName = addOp.out;
      }
      if (i + 1 < ops.length && ops[i + 1].op === "silu" && ops[i + 1].x === outName) {
        const siluOp = ops[++i];
        outName = siluOp.out;
        applySiLU = true;
      }

      const outSh = { C: outC, H: outH, W: outW };
      shapes.set(outName, outSh);
      passes.push({
        op,
        x: op.x,
        resName,
        out: outName,
        applySiLU,
        inSh,
        outSh,
        kH,
        kW,
      });
    } else if (op.op === "reshape" || op.op === "linear" || op.op === "softmax") {
      tailStart = i;
      break;
    } else {
      throw new Error(`Unsupported intermediate op before reshape: ${op.op}`);
    }
  }
  return {
    passes,
    tailOps: ops.slice(tailStart),
    convOutName: passes[passes.length - 1].out,
    convOutShape: passes[passes.length - 1].outSh,
  };
}

export function createWebGLCardRunner(model, cpuFallbackFn) {
  const hasOffscreen = typeof OffscreenCanvas !== "undefined";
  const hasDocument = typeof document !== "undefined";
  if (!hasOffscreen && !hasDocument) return null;

  const tryCreateGL = (target) => {
    try {
      const ctx = target.getContext("webgl2", {
        alpha: false,
        antialias: false,
        depth: false,
        stencil: false,
        preserveDrawingBuffer: false,
        powerPreference: "high-performance",
      });
      if (!ctx || !ctx.getExtension("EXT_color_buffer_float")) return null;
      return ctx;
    } catch {
      return null;
    }
  };

  let canvas = null;
  let gl = null;
  if (hasOffscreen) {
    canvas = new OffscreenCanvas(1, 1);
    gl = tryCreateGL(canvas);
  }
  if (!gl && hasDocument) {
    canvas = document.createElement("canvas");
    canvas.width = 1;
    canvas.height = 1;
    gl = tryCreateGL(canvas);
  }
  if (!gl) return null;

  let plan, vertShader, vao, dummyResTex;
  const maxTexSize = gl.getParameter(gl.MAX_TEXTURE_SIZE) || 4096;
  const maxBatch = Math.max(1, Math.min(32, Math.floor(maxTexSize / model.patchHeight)));
  const MAX_FBO_POOLS = 8;
  const programCache = new Map();
  const weightResources = [];
  const fboPools = new Map(); // batchSize -> Map<tensorName, { tex, fbo, texW, texH }>
  let inputTexCache = null; // { tex, B, texW, texH }

  try {
    plan = compilePasses(model);
    vertShader = compileShader(gl, gl.VERTEX_SHADER, VERT_SRC);
    vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    dummyResTex = createFloatTexture(gl, 1, 1, new Float32Array([0, 0, 0, 0]));

    for (const pass of plan.passes) {
      const { op, inSh, outSh, kH, kW } = pass;
      const wPacked = packWeightTexture(op.w.data, outSh.C, inSh.C, kH, kW);
      const bPacked = packBiasTexture(op.b.data, outSh.C);
      const progKey = `${wPacked.inCG}x${kH}x${kW}`;
      let prog = programCache.get(progKey);
      if (!prog) {
        prog = createProgram(gl, vertShader, buildConvFragSrc(wPacked.inCG, kH, kW));
        programCache.set(progKey, prog);
      }
      const wTex = createFloatTexture(gl, wPacked.texW, wPacked.texH, wPacked.buf);
      const bTex = createFloatTexture(gl, bPacked.outCG, 1, bPacked.buf);
      weightResources.push({ wTex, bTex });
      pass.prog = prog;
      pass.wTex = wTex;
      pass.bTex = bTex;
      pass.inCG = wPacked.inCG;
      pass.outCG = wPacked.outCG;
      pass.locs = {
        uX: gl.getUniformLocation(prog, "uX"),
        uW: gl.getUniformLocation(prog, "uW"),
        uBias: gl.getUniformLocation(prog, "uBias"),
        uRes: gl.getUniformLocation(prog, "uRes"),
        uInSize: gl.getUniformLocation(prog, "uInSize"),
        uStride: gl.getUniformLocation(prog, "uStride"),
        uPad: gl.getUniformLocation(prog, "uPad"),
        uOutH: gl.getUniformLocation(prog, "uOutH"),
        uOutCG: gl.getUniformLocation(prog, "uOutCG"),
        uHasRes: gl.getUniformLocation(prog, "uHasRes"),
        uApplySiLU: gl.getUniformLocation(prog, "uApplySiLU"),
      };
    }
  } catch {
    return null;
  }

  function getPoolForBatch(B) {
    let pool = fboPools.get(B);
    if (!pool) {
      if (fboPools.size >= MAX_FBO_POOLS) {
        const oldestKey = fboPools.keys().next().value;
        const oldestPool = fboPools.get(oldestKey);
        for (const entry of oldestPool.values()) {
          gl.deleteFramebuffer(entry.fbo);
          gl.deleteTexture(entry.tex);
        }
        fboPools.delete(oldestKey);
      }
      pool = new Map();
      for (const pass of plan.passes) {
        const texW = pass.outSh.W * pass.outCG;
        const texH = pass.outSh.H * B;
        const tex = createFloatTexture(gl, texW, texH, null);
        const fbo = gl.createFramebuffer();
        gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
        if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
          throw new Error("WebGL2 float FBO incomplete");
        }
        pool.set(pass.out, { tex, fbo, texW, texH });
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      fboPools.set(B, pool);
    }
    return pool;
  }

  function runTailCPU(convFlat, B) {
    const env = new Map();
    env.set(plan.convOutName, {
      data: convFlat,
      C: plan.convOutShape.C,
      H: plan.convOutShape.H,
      W: plan.convOutShape.W,
    });
    for (const op of plan.tailOps) {
      if (op.op === "reshape") {
        const x = env.get(op.x);
        env.set(op.out, { data: x.data, C: x.C * x.H * x.W, H: 1, W: 1 });
      } else if (op.op === "linear") {
        const x = env.get(op.x);
        const [outF, inF] = op.w.shape;
        const out = new Float32Array(B * outF);
        const w = op.w.data, b = op.b.data, src = x.data;
        for (let bi = 0; bi < B; bi++) {
          const inOff = bi * inF;
          const outOff = bi * outF;
          for (let o = 0; o < outF; o++) {
            let sum = b[o];
            const wRow = o * inF;
            for (let j = 0; j < inF; j++) sum += src[inOff + j] * w[wRow + j];
            out[outOff + o] = sum;
          }
        }
        env.set(op.out, { data: out, C: outF, H: 1, W: 1 });
      } else if (op.op === "softmax") {
        const x = env.get(op.x);
        const numC = x.C;
        const src = x.data;
        const out = new Float32Array(src.length);
        for (let bi = 0; bi < B; bi++) {
          const off = bi * numC;
          let maxV = -Infinity;
          for (let c = 0; c < numC; c++) if (src[off + c] > maxV) maxV = src[off + c];
          let sumE = 0;
          for (let c = 0; c < numC; c++) {
            const e = Math.exp(src[off + c] - maxV);
            out[off + c] = e;
            sumE += e;
          }
          const inv = 1 / sumE;
          for (let c = 0; c < numC; c++) out[off + c] *= inv;
        }
        env.set(op.out, { data: out, C: numC, H: 1, W: 1 });
      }
    }
    const finalOut = env.get(model.output);
    const numC = finalOut.C;
    const rows = new Array(B);
    for (let b = 0; b < B; b++) rows[b] = finalOut.data.slice(b * numC, (b + 1) * numC);
    return rows;
  }

  function runChunk(batchData, batchSize) {
    const inH = model.patchHeight;
    const inW = model.patchWidth;
    const packed = packInputBatch(batchData, batchSize, 3, inH, inW);
    if (!inputTexCache || inputTexCache.B !== batchSize) {
      if (inputTexCache) gl.deleteTexture(inputTexCache.tex);
      inputTexCache = {
        tex: createFloatTexture(gl, packed.texW, packed.texH, packed.buf),
        B: batchSize,
        texW: packed.texW,
        texH: packed.texH,
      };
    } else {
      gl.bindTexture(gl.TEXTURE_2D, inputTexCache.tex);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, packed.texW, packed.texH, gl.RGBA, gl.FLOAT, packed.buf);
    }

    const pool = getPoolForBatch(batchSize);
    gl.bindVertexArray(vao);
    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);

    for (const pass of plan.passes) {
      const dst = pool.get(pass.out);
      const xTex = pass.x === model.input ? inputTexCache.tex : pool.get(pass.x).tex;
      const resTex = pass.resName ? pool.get(pass.resName).tex : dummyResTex;

      gl.bindFramebuffer(gl.FRAMEBUFFER, dst.fbo);
      gl.viewport(0, 0, dst.texW, dst.texH);
      gl.useProgram(pass.prog);

      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, xTex);
      gl.uniform1i(pass.locs.uX, 0);

      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, pass.wTex);
      gl.uniform1i(pass.locs.uW, 1);

      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, pass.bTex);
      gl.uniform1i(pass.locs.uBias, 2);

      gl.activeTexture(gl.TEXTURE3);
      gl.bindTexture(gl.TEXTURE_2D, resTex);
      gl.uniform1i(pass.locs.uRes, 3);

      gl.uniform2i(pass.locs.uInSize, pass.inSh.W, pass.inSh.H);
      gl.uniform2i(pass.locs.uStride, pass.op.strideW, pass.op.strideH);
      gl.uniform2i(pass.locs.uPad, pass.op.padL, pass.op.padT);
      gl.uniform1i(pass.locs.uOutH, pass.outSh.H);
      gl.uniform1i(pass.locs.uOutCG, pass.outCG);
      gl.uniform1i(pass.locs.uHasRes, pass.resName ? 1 : 0);
      gl.uniform1i(pass.locs.uApplySiLU, pass.applySiLU ? 1 : 0);

      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }

    const lastDst = pool.get(plan.convOutName);
    gl.bindFramebuffer(gl.FRAMEBUFFER, lastDst.fbo);
    const readBuf = new Float32Array(lastDst.texW * lastDst.texH * 4);
    gl.readPixels(0, 0, lastDst.texW, lastDst.texH, gl.RGBA, gl.FLOAT, readBuf);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);

    const convFlat = unpackOutputBatch(
      readBuf,
      plan.convOutShape.C,
      plan.convOutShape.H,
      plan.convOutShape.W,
      batchSize
    );
    return runTailCPU(convFlat, batchSize);
  }

  let disposed = false;
  const runner = {
    ready: true,
    backend: "webgl2",
    maxInitDiff: 0,
    run(batchData, batchSize) {
      if (disposed || gl.isContextLost()) {
        runner.ready = false;
        throw new Error("WebGL2 context lost");
      }
      if (batchSize <= maxBatch) return runChunk(batchData, batchSize);
      const patchFloats = 3 * model.patchHeight * model.patchWidth;
      const rows = [];
      for (let offset = 0; offset < batchSize; offset += maxBatch) {
        const chunkSize = Math.min(maxBatch, batchSize - offset);
        const sub = batchData.subarray(offset * patchFloats, (offset + chunkSize) * patchFloats);
        rows.push(...runChunk(sub, chunkSize));
      }
      return rows;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      runner.ready = false;
      try {
        for (const prog of programCache.values()) gl.deleteProgram(prog);
        gl.deleteShader(vertShader);
        gl.deleteVertexArray(vao);
        gl.deleteTexture(dummyResTex);
        for (const r of weightResources) {
          gl.deleteTexture(r.wTex);
          gl.deleteTexture(r.bTex);
        }
        if (inputTexCache) gl.deleteTexture(inputTexCache.tex);
        for (const pool of fboPools.values()) {
          for (const entry of pool.values()) {
            gl.deleteFramebuffer(entry.fbo);
            gl.deleteTexture(entry.tex);
          }
        }
      } catch {}
    },
  };

  canvas.addEventListener?.("webglcontextlost", (e) => {
    e.preventDefault();
    runner.ready = false;
  });

  // Startup parity check against CPU fallback
  try {
    const sampleCount = 3 * model.patchHeight * model.patchWidth;
    const probe = new Float32Array(sampleCount);
    for (let i = 0; i < sampleCount; i++) probe[i] = ((i * 73 + 19) % 101) / 100;
    const gpuOut = runner.run(probe, 1)[0];
    const cpuOut = cpuFallbackFn(model, probe, 1, 3)[0];
    let maxDiff = 0;
    for (let c = 0; c < gpuOut.length; c++) {
      const d = Math.abs(gpuOut[c] - cpuOut[c]);
      if (d > maxDiff) maxDiff = d;
    }
    runner.maxInitDiff = maxDiff;
    if (!Number.isFinite(maxDiff) || maxDiff >= 1e-3) {
      runner.dispose();
      return null;
    }
    return runner;
  } catch {
    runner.dispose();
    return null;
  }
}
