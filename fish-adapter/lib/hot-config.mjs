// 热读配置键清单（唯一真源，2026-12-31 主人拍板收拢）：列在这里的配置键由适配器运行期现读 config.json，
// 控制台应用保存后立即生效、不需要重启适配器。新增免重启键只改这一处；控制台通过 /api/config 的 hotConfigKeys
// 下发给浏览器端 app.js（前端不走 Node import），自动化测试也可直接 import 本清单核对。
export const HOT_CONFIG_KEYS = [
  'replyGuard.enabled',
  'replyGuard.rewrite.enabled',
  'replyGuard.rewrite.maxAttempts',
  'video.enabled',
];

export function isHotConfigKey(key) {
  return HOT_CONFIG_KEYS.includes(key);
}
