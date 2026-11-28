// 应用入口。中文注释用来检验行号计算：多字节字符不影响行号。
import type { api } from "../base/index.ts";
import { secret } from "../base/internal.ts";
import OpenAI from "openai";
import { z } from "zod";
import { button } from "@fx/ui";
import { hidden } from "@fx/ui/src/secret.ts";

export async function run(): Promise<unknown> {
  const legacy = await import("../legacy/old.ts");
  return [secret, OpenAI, z, button, hidden, legacy] satisfies unknown[] as unknown as typeof api;
}
