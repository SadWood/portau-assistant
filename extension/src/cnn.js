// Pure zero-dependency Float16 decoder + tight Float32 CNN runner for V8.

function decodeFloat16Array(buffer, byteOffset, byteLength) {
  const count = byteLength >> 1;
  const src = new Uint16Array(buffer, byteOffset, count);
  const dst = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    const h = src[i];
    const s = (h & 0x8000) >> 15;
    const e = (h & 0x7c00) >> 10;
    const f = h & 0x03ff;
    if (e === 0) {
      dst[i] = (s ? -1 : 1) * Math.pow(2, -14) * (f / 1024);
    } else if (e === 0x1f) {
      dst[i] = f ? NaN : (s ? -Infinity : Infinity);
    } else {
      dst[i] = (s ? -1 : 1) * Math.pow(2, e - 15) * (1 + f / 1024);
    }
  }
  return dst;
}

export function loadFloat16Model(manifest, binBuffer) {
  const weights = new Map();
  const getTensor = (info) => {
    const key = `${info.offset}:${info.length}`;
    let t = weights.get(key);
    if (!t) {
      t = {
        shape: info.shape,
        data: decodeFloat16Array(binBuffer, info.offset, info.length),
      };
      weights.set(key, t);
    }
    return t;
  };

  const ops = manifest.layers.map((layer) => {
    if (layer.op === "conv") {
      return {
        op: "conv",
        x: layer.x,
        out: layer.out,
        strideH: layer.strides[0],
        strideW: layer.strides[1],
        padT: layer.pad[0],
        padL: layer.pad[2],
        w: getTensor(layer.weight),
        b: getTensor(layer.bias),
      };
    }
    if (layer.op === "linear") {
      return {
        op: "linear",
        x: layer.x,
        out: layer.out,
        w: getTensor(layer.weight),
        b: getTensor(layer.bias),
      };
    }
    return { ...layer };
  });

  return {
    input: manifest.input,
    output: manifest.output,
    classes: manifest.classes,
    patchWidth: manifest.patchWidth,
    patchHeight: manifest.patchHeight,
    ops,
  };
}

function conv2dNCHW(x, B, inC, inH, inW, w, b, outC, kH, kW, strideH, strideW, padT, padL) {
  const outH = Math.floor((inH + padT * 2 - kH) / strideH) + 1;
  const outW = Math.floor((inW + padL * 2 - kW) / strideW) + 1;
  const outPlane = outH * outW;
  const inPlane = inH * inW;
  const inBatchStride = inC * inPlane;
  const outBatchStride = outC * outPlane;
  const K = inC * kH * kW;
  const col = new Float32Array(outPlane * K);
  const out = new Float32Array(B * outBatchStride);

  for (let batch = 0; batch < B; batch++) {
    const inBaseB = batch * inBatchStride;
    const outBaseB = batch * outBatchStride;
    if (kH === 1 && kW === 1 && padT === 0 && padL === 0 && strideH === 1 && strideW === 1) {
      for (let pos = 0; pos < outPlane; pos++) {
        const dst = pos * inC;
        for (let ic = 0; ic < inC; ic++) {
          col[dst + ic] = x[inBaseB + ic * inPlane + pos];
        }
      }
    } else {
      let dstPos = 0;
      for (let oy = 0; oy < outH; oy++) {
        const iy0 = oy * strideH - padT;
        for (let ox = 0; ox < outW; ox++) {
          const ix0 = ox * strideW - padL;
          let dst = dstPos * K;
          for (let ic = 0; ic < inC; ic++) {
            const icBase = inBaseB + ic * inPlane;
            for (let ky = 0; ky < kH; ky++) {
              const iy = iy0 + ky;
              if (iy < 0 || iy >= inH) {
                for (let kx = 0; kx < kW; kx++) col[dst++] = 0;
              } else {
                const row = icBase + iy * inW;
                for (let kx = 0; kx < kW; kx++) {
                  const ix = ix0 + kx;
                  col[dst++] = (ix >= 0 && ix < inW) ? x[row + ix] : 0;
                }
              }
            }
          }
          dstPos++;
        }
      }
    }

    let oc = 0;
    for (; oc + 3 < outC; oc += 4) {
      const w0 = oc * K, w1 = (oc + 1) * K, w2 = (oc + 2) * K, w3 = (oc + 3) * K;
      const b0 = b[oc], b1 = b[oc + 1], b2 = b[oc + 2], b3 = b[oc + 3];
      const o0 = outBaseB + oc * outPlane;
      const o1 = o0 + outPlane, o2 = o1 + outPlane, o3 = o2 + outPlane;
      for (let pos = 0; pos < outPlane; pos++) {
        const cOff = pos * K;
        let s0 = b0, s1 = b1, s2 = b2, s3 = b3;
        for (let k = 0; k < K; k++) {
          const cv = col[cOff + k];
          s0 += w[w0 + k] * cv;
          s1 += w[w1 + k] * cv;
          s2 += w[w2 + k] * cv;
          s3 += w[w3 + k] * cv;
        }
        out[o0 + pos] = s0;
        out[o1 + pos] = s1;
        out[o2 + pos] = s2;
        out[o3 + pos] = s3;
      }
    }
    for (; oc < outC; oc++) {
      const w0 = oc * K, b0 = b[oc], o0 = outBaseB + oc * outPlane;
      for (let pos = 0; pos < outPlane; pos++) {
        const cOff = pos * K;
        let s0 = b0;
        for (let k = 0; k < K; k++) s0 += w[w0 + k] * col[cOff + k];
        out[o0 + pos] = s0;
      }
    }
  }
  return { data: out, C: outC, H: outH, W: outW };
}

export function runModelCPU(model, batchData, batchSize, inC) {
  const env = new Map();
  env.set(model.input, {
    data: batchData,
    C: inC,
    H: model.patchHeight,
    W: model.patchWidth,
  });

  for (const op of model.ops) {
    if (op.op === "conv") {
      const x = env.get(op.x);
      const [outC, _, kH, kW] = op.w.shape;
      const res = conv2dNCHW(
        x.data,
        batchSize,
        x.C,
        x.H,
        x.W,
        op.w.data,
        op.b.data,
        outC,
        kH,
        kW,
        op.strideH,
        op.strideW,
        op.padT,
        op.padL
      );
      env.set(op.out, res);
    } else if (op.op === "silu") {
      const x = env.get(op.x);
      const src = x.data;
      const out = new Float32Array(src.length);
      for (let i = 0; i < src.length; i++) {
        const v = src[i];
        out[i] = v / (1 + Math.exp(-v));
      }
      env.set(op.out, { data: out, C: x.C, H: x.H, W: x.W });
    } else if (op.op === "add") {
      const a = env.get(op.x);
      const b = env.get(op.y);
      const da = a.data, db = b.data;
      const out = new Float32Array(da.length);
      for (let i = 0; i < da.length; i++) out[i] = da[i] + db[i];
      env.set(op.out, { data: out, C: a.C, H: a.H, W: a.W });
    } else if (op.op === "reshape") {
      const x = env.get(op.x);
      const dim = x.C * x.H * x.W;
      env.set(op.out, { data: x.data, C: dim, H: 1, W: 1 });
    } else if (op.op === "linear") {
      const x = env.get(op.x);
      const [outF, inF] = op.w.shape;
      const out = new Float32Array(batchSize * outF);
      const w = op.w.data, b = op.b.data, src = x.data;
      for (let bi = 0; bi < batchSize; bi++) {
        const inOff = bi * inF;
        const outOff = bi * outF;
        for (let o = 0; o < outF; o++) {
          let sum = b[o];
          const wRow = o * inF;
          for (let j = 0; j < inF; j++) {
            sum += src[inOff + j] * w[wRow + j];
          }
          out[outOff + o] = sum;
        }
      }
      env.set(op.out, { data: out, C: outF, H: 1, W: 1 });
    } else if (op.op === "softmax") {
      const x = env.get(op.x);
      const numC = x.C;
      const src = x.data;
      const out = new Float32Array(src.length);
      for (let bi = 0; bi < batchSize; bi++) {
        const off = bi * numC;
        let maxV = -Infinity;
        for (let c = 0; c < numC; c++) {
          if (src[off + c] > maxV) maxV = src[off + c];
        }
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
  const rows = [];
  for (let b = 0; b < batchSize; b++) {
    rows.push(finalOut.data.slice(b * numC, (b + 1) * numC));
  }
  return rows;
}

export function runModel(model, batchData, batchSize, inC) {
  if (model._gpuRunner?.ready && inC === 3) {
    try {
      return model._gpuRunner.run(batchData, batchSize);
    } catch (err) {
      console.warn("[Portau] WebGL2 runner fallback to CPU:", err);
      model._gpuRunner.ready = false;
    }
  }
  return runModelCPU(model, batchData, batchSize, inC);
}
