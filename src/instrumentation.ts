// Next.js instrumentation：服务进程启动时执行一次（仅 nodejs 运行时）
// 用于拉起进程内调度器，实现新闻/行情数据每日自动更新
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { startScheduler } = await import("@/lib/scheduler");
  startScheduler();
  // 启动预热：/api/review/latest 冷算在请求线程做逐日汇总（全历史情绪 + 主题新闻聚合），
  // 首次访问要等好几秒。启动 20s 后（与调度器缺口自检同时点，DB 大概率已就绪）后台预热一次写缓存。
  // 失败（如启动时 DB 尚不可用 / 库为空）只记日志，不重试、不阻塞启动。
  setTimeout(() => {
    void import("@/lib/services/review")
      .then(({ getReviewBundle }) => getReviewBundle())
      .then(() => console.log("[warmup] review:full:latest 预热完成"))
      .catch((e) => console.warn("[warmup] review:full:latest 预热跳过：" + (e as Error).message));
  }, 20_000).unref?.();
}
