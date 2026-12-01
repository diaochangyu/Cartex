// `cartex setup`：薄封装层，直接委托 @cartex/hosts 的 HostAdapter SPI 统一生成 7 大终端项目级配置（ADR-0020）。
import {
  runHostSetup,
  type HostSetupFileChange,
  type HostSetupResult,
  type HostSetupTarget,
} from "@cartex/hosts";

export type SetupTarget = HostSetupTarget;
export type SetupFileChange = HostSetupFileChange;
export type SetupResult = HostSetupResult;

export function runSetup(
  repoRootInput: string,
  target: SetupTarget = "project",
  options: { dryRun?: boolean; scope?: "project" | "global"; homeDir?: string } = {},
): SetupResult {
  return runHostSetup(repoRootInput, target, options);
}
