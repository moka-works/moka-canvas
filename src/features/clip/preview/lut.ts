/**
 * A `.cube` 3D LUT, and the little WebGL shader that can wear one.
 *
 * The exporter hands the file to ffmpeg; the preview has to do the lookup
 * itself, so the table is read here and uploaded as a 3D texture. A browser
 * without WebGL2 falls back to no lookup at all, and the stage says so rather
 * than showing an ungraded picture as if it were the file.
 */

export interface CubeLut {
  size: number;
  /** Red fastest, then green, then blue, as `.cube` stores it. */
  data: Float32Array;
}

/** Reads a 32³ or 33³ `.cube`; null when it is anything else. */
export function parseCubeLut(text: string): CubeLut | null {
  let size: number | null = null;
  const rows: number[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    if (line.startsWith("LUT_3D_SIZE")) {
      const value = Number(line.slice("LUT_3D_SIZE".length).trim());
      if (value !== 32 && value !== 33) return null;
      size = value;
      continue;
    }
    if (
      line.startsWith("TITLE") ||
      line.startsWith("DOMAIN_MIN") ||
      line.startsWith("DOMAIN_MAX")
    )
      continue;
    if (line.startsWith("LUT_1D_SIZE")) return null;
    const parts = line.split(/\s+/).slice(0, 3).map(Number);
    if (parts.length < 3 || parts.some((value) => !Number.isFinite(value)))
      return null;
    rows.push(parts[0], parts[1], parts[2]);
  }
  if (size === null || rows.length !== size * size * size * 3) return null;
  return { size, data: new Float32Array(rows) };
}

const VERTEX = `#version 300 es
in vec2 corner;
out vec2 uv;
void main() {
  uv = corner * 0.5 + 0.5;
  gl_Position = vec4(corner, 0.0, 1.0);
}`;

const FRAGMENT = `#version 300 es
precision highp float;
precision highp sampler3D;
in vec2 uv;
uniform sampler2D frame;
uniform sampler3D lut;
uniform float intensity;
out vec4 outColor;
void main() {
  vec4 base = texture(frame, uv);
  vec3 graded = texture(lut, clamp(base.rgb, 0.0, 1.0)).rgb;
  outColor = vec4(mix(base.rgb, graded, intensity), base.a);
}`;

function compile(
  gl: WebGL2RenderingContext,
  kind: number,
  source: string,
): WebGLShader | null {
  const shader = gl.createShader(kind);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  return gl.getShaderParameter(shader, gl.COMPILE_STATUS) ? shader : null;
}

/** One WebGL2 surface, reused for every LUT frame in the stage. */
export class LutRenderer {
  private gl: WebGL2RenderingContext | null = null;
  private program: WebGLProgram | null = null;
  private frame: WebGLTexture | null = null;
  private surface: HTMLCanvasElement | null = null;
  private failed = false;

  /** The source with the LUT mixed over it, or null when the browser cannot. */
  apply(
    source: CanvasImageSource,
    lut: CubeLut,
    intensity: number,
  ): HTMLCanvasElement | null {
    const size = sourceSize(source);
    if (size === null || this.failed) return null;
    const gl = this.ensure();
    if (!gl) {
      this.failed = true;
      return null;
    }
    const canvas = this.surface!;
    if (canvas.width !== size.width || canvas.height !== size.height) {
      canvas.width = size.width;
      canvas.height = size.height;
    }
    const frame = this.frame!;
    gl.bindTexture(gl.TEXTURE_2D, frame);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      source as TexImageSource,
    );
    const lutTexture = gl.createTexture();
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_3D, lutTexture);
    gl.texImage3D(
      gl.TEXTURE_3D,
      0,
      gl.RGB32F,
      lut.size,
      lut.size,
      lut.size,
      0,
      gl.RGB,
      gl.FLOAT,
      lut.data,
    );
    for (const axis of [
      gl.TEXTURE_WRAP_S,
      gl.TEXTURE_WRAP_T,
      gl.TEXTURE_WRAP_R,
    ])
      gl.texParameteri(gl.TEXTURE_3D, axis, gl.CLAMP_TO_EDGE);
    for (const filter of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER])
      gl.texParameteri(gl.TEXTURE_3D, filter, gl.LINEAR);
    gl.uniform1i(gl.getUniformLocation(this.program!, "lut"), 1);
    gl.uniform1f(
      gl.getUniformLocation(this.program!, "intensity"),
      Math.max(0, Math.min(1, intensity)),
    );
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
    gl.deleteTexture(lutTexture);
    gl.activeTexture(gl.TEXTURE0);
    return canvas;
  }

  private ensure(): WebGL2RenderingContext | null {
    if (this.gl) return this.gl;
    if (typeof document === "undefined") return null;
    const canvas = document.createElement("canvas");
    const gl = canvas.getContext("webgl2", { premultipliedAlpha: false });
    if (!gl) return null;
    const vertex = compile(gl, gl.VERTEX_SHADER, VERTEX);
    const fragment = compile(gl, gl.FRAGMENT_SHADER, FRAGMENT);
    if (!vertex || !fragment) return null;
    const program = gl.createProgram();
    if (!program) return null;
    gl.attachShader(program, vertex);
    gl.attachShader(program, fragment);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return null;
    gl.useProgram(program);
    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]),
      gl.STATIC_DRAW,
    );
    const corner = gl.getAttribLocation(program, "corner");
    gl.enableVertexAttribArray(corner);
    gl.vertexAttribPointer(corner, 2, gl.FLOAT, false, 0, 0);
    const frame = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, frame);
    for (const axis of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T])
      gl.texParameteri(gl.TEXTURE_2D, axis, gl.CLAMP_TO_EDGE);
    for (const filter of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER])
      gl.texParameteri(gl.TEXTURE_2D, filter, gl.LINEAR);
    gl.uniform1i(gl.getUniformLocation(program, "frame"), 0);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    this.gl = gl;
    this.program = program;
    this.frame = frame;
    this.surface = canvas;
    return gl;
  }
}

function sourceSize(
  source: CanvasImageSource,
): { width: number; height: number } | null {
  if (
    typeof HTMLVideoElement !== "undefined" &&
    source instanceof HTMLVideoElement
  )
    return source.videoWidth > 0
      ? { width: source.videoWidth, height: source.videoHeight }
      : null;
  if (
    typeof HTMLImageElement !== "undefined" &&
    source instanceof HTMLImageElement
  )
    return source.naturalWidth > 0
      ? { width: source.naturalWidth, height: source.naturalHeight }
      : null;
  if (
    typeof HTMLCanvasElement !== "undefined" &&
    source instanceof HTMLCanvasElement
  )
    return source.width > 0
      ? { width: source.width, height: source.height }
      : null;
  const sized = source as { width?: number; height?: number };
  return sized.width && sized.height
    ? { width: sized.width, height: sized.height }
    : null;
}
