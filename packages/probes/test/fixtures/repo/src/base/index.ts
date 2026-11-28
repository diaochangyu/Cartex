// 基础层：下面这行违反 base-is-bottom（base 不得依赖 app）
import { run } from "../app/index.ts";

export const api = () => run;
