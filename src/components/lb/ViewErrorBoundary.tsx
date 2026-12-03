"use client";

// ============================================================
// 视图级错误边界（fix/page-blank 最小修复 · 2026-12-03）
//
// 背景：全应用此前没有任何 ErrorBoundary，视图按 hash 条件渲染在
// page.tsx 内。任一视图在渲染/副作用中抛出未捕获异常时，React 19 会把
// 整棵根树卸载——生产模式（bun run start / standalone）没有 dev 错误遮罩，
// 表现就是整页白屏，且此后所有导航点击均无响应（复现口径「页面点击之后
// 其他页面不显示」）。
//
// 本组件只做一件事：把渲染错误限制在当前视图内，降级为局部错误卡
// （含「重试」与「返回今日复盘」），保证 Header/导航/其他页面照常可用。
// 用法见 page.tsx：以 key={route.view} 包裹视图切换区，导航自动重挂、
// 错误态自动清零，不需要额外的 reset 逻辑。
// ============================================================
import { Component, type ReactNode } from "react";
import { AlertTriangle, Home, RefreshCw } from "lucide-react";

interface Props {
  children: ReactNode;
}

interface State {
  error: Error | null;
}

export default class ViewErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error) {
    // 保留现场日志，便于按视图定位（浏览器 console 可见）
    console.error("[ViewErrorBoundary] 视图渲染错误:", error);
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <div className="flex flex-col items-center justify-center gap-3 rounded border border-warn-soft bg-warn-bg py-20">
        <AlertTriangle className="h-8 w-8 text-warn" />
        <p className="max-w-md px-4 text-center text-sm text-muted-foreground">
          当前页面渲染出错（{error.message || "未知错误"}）。导航与其他页面不受影响，可重试或返回首页。
        </p>
        <div className="flex items-center gap-2">
          <button
            onClick={() => this.setState({ error: null })}
            className="flex items-center gap-1.5 rounded-[4px] border border-border bg-card px-3 py-1.5 text-xs text-fg2 hover:bg-muted"
          >
            <RefreshCw className="h-3.5 w-3.5" /> 重试
          </button>
          <button
            onClick={() => (location.hash = "#/")}
            className="flex items-center gap-1.5 rounded-[4px] border border-border bg-card px-3 py-1.5 text-xs text-fg2 hover:bg-muted"
          >
            <Home className="h-3.5 w-3.5" /> 返回今日复盘
          </button>
        </div>
      </div>
    );
  }
}
