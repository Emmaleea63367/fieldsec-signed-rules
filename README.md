# 断网端防护规则的撤信更新与未知处置

这里保存本机演练用的合成观测。标识、内容和回执只对应本地样本。

## 资料与字段

`fixtures/observations.json` 保存各来源的观测、目录或回执。演练中的时钟与机器墙钟无关。条目未给时间时属于输入的起始状态。不同来源给出的回执只描述各自看到的事实。

rulesets 给包标识、基包、格式、签发方和可用规则列表。compat 声明终端支持的格式。packagesOnHand 是站点已持有的包。signals 中 scan 给终端、本地对象、包、规则及 hit/clear/unknown；未覆盖不得生成 clear。
events 按演练分钟给 untrust、false-positive、install 和 check 的观测。unknown 表示没有可信完成信号。
recheckSlots 为本地同一时间可用的补扫处理数量。untrust 不等于 false-positive。规则目录只含名称与覆盖，不包含任何危险内容。

initialInstall 依次给终端、初始已安装包和回执时刻。check 依次给时间、类别、终端、对象、包、规则和结果。同一对象可有不同规则的独立扫描证据。

## 本地读取

使用 Node.js 22.23.4，依赖 Node.js 自带模块。

```sh
npm ci --offline --ignore-scripts
npm test
npm run inspect
```

资料查看命令输出各顶层资料项的记录数量。其可选参数是另一个 JSON 观测文件的路径。测试检查合成样本的关系与读取；资料查看不向真实设备或存储提交处置操作。
