/** How the pipelines reach a model. The worker binds this to ONNX Runtime, the tests to plain functions. */
export interface TensorLike { data: Float32Array | BigInt64Array; dims: readonly number[] }
export type RunModel = (file: string, feeds: Record<string, TensorLike> | TensorLike) => Promise<Record<string, TensorLike>>
export const floats = (t: TensorLike | undefined): Float32Array => {
  if (!(t?.data instanceof Float32Array)) throw new Error('unexpected model output')
  return t.data
}
export const firstOut = (out: Record<string, TensorLike>): TensorLike => Object.values(out)[0]
