# 本轮工作区权限恢复记录

运行测试前，PowerShell进程因 `grantWrite(D:\ESP32)` 启动失败。经本会话授权，以非受限方式运行官方诊断/修复脚本；不是关闭沙箱后继续运行全部任务。

检查发现 D:\ESP32 当前用户有 WRITE_DAC、缺 WRITE_OWNER。脚本只在该目录增加当前用户 FullControl 权限项，不更改文件内容/所有者；复查两个权限均为true。未移除任何应用包权限。子树扫描到2000目录后截断，不代表扫描了所有子目录。

随后原工作区受限命令 `node --version` 成功，Node v24.18.0。

报告：[权限报告](<D:/ESP32-permission-recovery/acl-report-22ade57fc7f941e88ca8b309bc366d87.jsonl>)。

需要恢复本次权限变化时，由用户执行本轮脚本打印的命令：

```powershell
pwsh -NoProfile -File 'D:\ESP32-permission-recovery\acl-backup-da087d7bc81b43de9d2becc2b8c105da.json.ps1' -Path 'D:\ESP32' -AllowRoot 'D:\ESP32' -Restore 'D:\ESP32-permission-recovery\acl-backup-da087d7bc81b43de9d2becc2b8c105da.json'
```

后续 `node --test` 因沙箱不支持子进程管道而出现EPERM，改成直接执行测试文件，不涉及额外权限修改。第4周回归另遇SQLite只读写入错误；本轮没有继续修复该问题或声称该回归通过。
