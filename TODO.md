# TODO

## 迭代末期：在 opengame 上重新打开 CI

合入 `opengame` 的 PR 目前关掉了这四项检查，因为一次提交要等二十分钟以上：

- PR Test / check-changes
- PR Test / pr-test (macos-latest)
- PR Test / pr-test (windows-2022)
- Check DTS / check-dts

迭代末期删掉下面两处对 `opengame` 的跳过，让检查重新在这个分支上跑：

- `.github/workflows/pr-test.yml`：`pull_request.branches-ignore` 里的 `opengame`，以及评论 `rerun pr test` 时对 base 为 `opengame` 的跳过
- `.github/workflows/check-dts.yml`：`pull_request.branches-ignore` 里的 `opengame`

其它分支的检查没有关。
