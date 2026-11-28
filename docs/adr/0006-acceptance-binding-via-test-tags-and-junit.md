# 验收条款通过测试名标记绑定，并以 JUnit XML 为唯一输入

测试通过名字中的 `[AC:<条款ID>]` 标记关联验收条款，`verify_cmd` 必须输出 JUnit XML。这样 Cartex 不需要为每个测试框架写适配器，任何能输出 JUnit XML 的框架都能接入。代价是项目必须遵守命名约定并配置 JUnit 报告输出。
