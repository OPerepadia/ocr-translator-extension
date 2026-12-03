// Plain tensors, as model inputs and outputs travel between workers.

export type TensorData =
  | { type: "float32"; data: Float32Array; dims: readonly number[] }
  | { type: "int64"; data: BigInt64Array; dims: readonly number[] };

/** Model inputs or outputs by name. */
export type Tensors = Record<string, TensorData>;

/** The buffers to move, not copy, when posting these tensors. */
export function tensorBuffers(tensors: Tensors): ArrayBuffer[] {
  return Object.values(tensors).map(({ data }) => data.buffer as ArrayBuffer);
}
