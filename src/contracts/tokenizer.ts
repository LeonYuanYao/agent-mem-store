import { getEncoding, type Tiktoken } from "js-tiktoken";

let shared: Tiktoken | undefined;

function instance(): Tiktoken {
  shared ??= getEncoding("o200k_base");
  return shared;
}

/**
 * The o200k tokenizer every module counts tokens with. One instance holds about
 * 100 MB of rank tables, so it is built once, on first use, and shared.
 */
export const o200kTokenizer: Pick<Tiktoken, "encode" | "decode"> = {
  encode: (...parameters: Parameters<Tiktoken["encode"]>) => instance().encode(...parameters),
  decode: (...parameters: Parameters<Tiktoken["decode"]>) => instance().decode(...parameters)
};
