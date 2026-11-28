# verify_cmd 把 JUnit XML 写到 CARTEX_JUNIT 指定的文件

ADR-0006 规定 `verify_cmd` 必须输出 JUnit XML，但没有说输出到哪里。约定为：探针运行 `verify_cmd` 时设置环境变量 `CARTEX_JUNIT`，值为 `.cartex/.runtime/verify/<模块ID>.xml` 的绝对路径，命令负责把报告写到这个文件，例如 `vitest run --reporter=junit --outputFile="$CARTEX_JUNIT"`。命令在仓库根目录下通过 shell 执行。不从标准输出读取报告，是因为包管理器和测试框架经常往标准输出里混入其他文字；也不让每个模块自己声明报告路径，以免路径约定散落在各个节点里。命令没有写出报告时，探针直接报错，并附上命令输出的最后几行。代价是 `verify_cmd` 必须引用这个环境变量，不能是与 Cartex 完全无关的现成命令。
