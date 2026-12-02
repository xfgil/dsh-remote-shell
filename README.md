# dsh-remote-shell

给 agent 加三个远程工具：在**允许的 SSH 主机**上跑命令、读文件、写文件。

走系统 `ssh.exe`，继承 `~/.ssh/config` 里的别名、密钥、端口、跳板，**不替换**本机的文件/终端服务——本机那套一点不动，远程是额外多出来的能力。

## 它解决什么

DSH 自带的 `read` / `write` / `bash` 只能碰本机。要动另一台机器，原来的办法是让 model 自己拼 `ssh user@host '...'`——引号转义、编码、超时全靠它临场发挥，中文在管道里烂成 `��` 是常事。

这个插件把这件事变成三个有 schema 的工具：主机是白名单里的别名，输出是结构化的 `{ host, command, exitCode, stdout, stderr, timedOut, truncated }`。

## 和「换执行世界」那类插件的区别

`fs` 和 `subprocess` 在宿主里是**单槽位服务**，一个 profile 只能有一个。`dsh-ssh` 那类插件属于「换执行世界」：装上之后本机的 `read` / `write` / `bash` 背后全变成远程主机，路径静默映射过去、不报错，出了事很难察觉。

这个反过来：**只注册工具，不碰服务**。

## 三个工具

| 工具 | 做什么 |
| --- | --- |
| `remote_exec` | 在远程主机上执行一条命令，返回 exitCode / stdout / stderr |
| `remote_read` | 读远程文本文件（带行号），支持 offset / limit |
| `remote_write` | 往远程写文本文件（创建父目录，覆盖已有内容） |

## 配置

```yaml
- id: remote-shell
  name: dsh-remote-shell
  config:
    hosts:
      nas: posix                 # 简写：只给 kind
      winbox:                    # 完整：还能给额外参数
        kind: windows
      box2: posix
    defaultTimeoutMs: 60000
    maxTimeoutMs: 300000
    maxOutputBytes: 200000
    sshPath: ''                  # 留空 = 用 C:\Windows\System32\OpenSSH\ssh.exe
```

`hosts` 里的键就是工具参数 `host` 能取的值，**不在白名单里的会直接抛错**，错误信息里会列出允许的有哪些。

## Windows 主机的编码

12D 那类机器的默认 shell 是 cmd、输出 GBK，中文在管道里会烂成 `��`。

所以 `kind: windows` 的主机一律走 `powershell -EncodedCommand`（参数是 base64 的 UTF-16LE，不经过 cmd 解析），并且加 `-NoProfile` 保证输出是 UTF-8。

## 装

```bash
# 作为 bundle 装
pnpm add git+https://github.com/xfgil/dsh-remote-shell.git
```

然后在 profile 的 `dsh.profile.bundles` 里加一条，重启生效。

## 环境要求

- DSH `>=0.2.0-rc.2`
- Windows 上系统自带 OpenSSH 客户端（Win10 1809+ 默认就有）
- 目标主机已经配在 `~/.ssh/config` 里，或者你有明确的 `user@host` 可用

## 已知限制

- **只支持 SSH**。没有 SSH 服务的主机连不上；RDP / WinRM 不在范围内。
- **没有交互**。命令要么带参数跑完，要么超时被杀。需要 TTY 的东西（`vim`、密码提示）用不了。
- **密码登录会卡住**。只用密钥认证；需要密码的主机会一直等到超时。
- 输出超过 `maxOutputBytes` 会被截断（返回值里 `truncated: true`），不会静默丢。

## 免责声明

自用工具，按「原样」提供，不附带任何担保。能连哪些主机、能跑什么命令，由使用者的白名单和 SSH 配置决定；作者不对使用后果承担责任。

## License

MIT
