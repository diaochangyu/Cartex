import React from "react";

export type NodeStatusKey =
  | "verified"
  | "locked"
  | "draft"
  | "stale"
  | "deprecated"
  | "unreviewed"
  | "data"
  | "external"
  | "spike";

export interface NodeStatusMeta {
  labelZh: string;
  labelEn: string;
  description: string;
  title: string;
}

export const NODE_STATUS_META: Record<NodeStatusKey, NodeStatusMeta> = {
  verified: {
    labelZh: "已验证",
    labelEn: "verified",
    description: "测试与现实图对账均已通过",
    title: "已验证 (verified)：测试与现实图对账均已通过",
  },
  locked: {
    labelZh: "已锁定",
    labelEn: "locked",
    description: "边界已确认，修改需先审后生效",
    title: "已锁定 (locked)：边界已确认，修改需先审后生效",
  },
  draft: {
    labelZh: "草稿",
    labelEn: "draft",
    description: "快速迭代中，允许先生效后审",
    title: "草稿 (draft)：快速迭代中，允许先生效后审",
  },
  stale: {
    labelZh: "已过期",
    labelEn: "stale",
    description: "上游契约已变更，需确认或重新验证",
    title: "已过期 (stale)：上游契约已变更，需确认或重新验证",
  },
  deprecated: {
    labelZh: "已废弃",
    labelEn: "deprecated",
    description: "不再建议新增依赖，待清理",
    title: "已废弃 (deprecated)：不再建议新增依赖，待清理",
  },
  unreviewed: {
    labelZh: "待审阅",
    labelEn: "unreviewed",
    description: "由 AI 创建或修改，尚未人工确认",
    title: "待人审阅 (unreviewed)：由 AI 创建或修改，尚未人工确认",
  },
  data: {
    labelZh: "数据存储",
    labelEn: "data",
    description: "数据库、缓存或持久化文件资产",
    title: "数据存储 (data)：数据库、缓存或持久化文件资产",
  },
  external: {
    labelZh: "外部依赖",
    labelEn: "external",
    description: "第三方包、外部 API 或宿主机服务",
    title: "外部依赖 (external)：第三方包、外部 API 或宿主机服务",
  },
  spike: {
    labelZh: "探索节点",
    labelEn: "spike",
    description: "临时技术探索，正式模块不得依赖",
    title: "探索节点 (spike)：临时技术探索，正式模块不得依赖",
  },
};

export function getNodeStatusMeta(status: string): NodeStatusMeta {
  if (status in NODE_STATUS_META) {
    return NODE_STATUS_META[status as NodeStatusKey];
  }
  return {
    labelZh: status,
    labelEn: status,
    description: status,
    title: status,
  };
}

function renderStatusSvgPath(status: NodeStatusKey): React.ReactNode {
  switch (status) {
    case "verified":
      // 勾选
      return (
        <>
          <circle cx="6" cy="6" r="4.6" />
          <path d="M3.8 6.1L5.4 7.7L8.4 4.5" />
        </>
      );
    case "locked":
      // 锁形
      return (
        <>
          <rect x="2.5" y="5.5" width="7" height="5" rx="1.2" />
          <path d="M4.2 5.5V4a1.8 1.8 0 0 1 3.6 0v1.5" />
        </>
      );
    case "draft":
      // 铅笔
      return (
        <>
          <path d="M7.8 2.2l2 2L4.4 9.6l-2.3.5.5-2.3 5.2-5.6Z" />
          <path d="M6.8 3.2l2 2" />
        </>
      );
    case "stale":
      // 警示三角
      return (
        <>
          <path d="M6 1.8L10.7 10H1.3L6 1.8Z" />
          <path d="M6 4.8v2.4" />
          <circle cx="6" cy="8.7" r="0.4" fill="currentColor" stroke="none" />
        </>
      );
    case "deprecated":
      // 禁止斜线
      return (
        <>
          <circle cx="6" cy="6" r="4.6" />
          <path d="M2.8 2.8L9.2 9.2" />
        </>
      );
    case "unreviewed":
      // 审阅之眼
      return (
        <>
          <path d="M1.3 6s1.8-3.1 4.7-3.1S10.7 6 10.7 6 8.9 9.1 6 9.1 1.3 6 1.3 6Z" />
          <circle cx="6" cy="6" r="1.4" />
        </>
      );
    case "data":
      // 圆柱数据库
      return (
        <>
          <ellipse cx="6" cy="3.1" rx="3.8" ry="1.5" />
          <path d="M2.2 3.1v5.8c0 .83 1.7 1.5 3.8 1.5s3.8-.67 3.8-1.5V3.1" />
          <path d="M2.2 6c0 .83 1.7 1.5 3.8 1.5s3.8-.67 3.8-1.5" />
        </>
      );
    case "external":
      // 外链箭头
      return (
        <>
          <path d="M5.2 2.4H2.6a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h6a1 1 0 0 0 1-1V6.8" />
          <path d="M6.8 1.8h3.4v3.4" />
          <path d="M5.5 6.5l4.7-4.7" />
        </>
      );
    case "spike":
      // 星芒
      return (
        <>
          <path d="M6 1.4v9.2M1.4 6h9.2M2.7 2.7l6.6 6.6M9.3 2.7L2.7 9.3" />
        </>
      );
  }
}

export interface NodeStatusIconProps {
  status: string;
  size?: number;
  className?: string;
}

export function NodeStatusIcon({ status, size = 12, className }: NodeStatusIconProps) {
  const key: NodeStatusKey = status in NODE_STATUS_META ? (status as NodeStatusKey) : "draft";
  const meta = NODE_STATUS_META[key];

  return (
    <span
      className={`cx-status-icon cx-status-icon-${key}${className ? ` ${className}` : ""}`}
      title={meta.title}
      aria-label={meta.title}
      role="img"
    >
      <svg
        width={size}
        height={size}
        viewBox="0 0 12 12"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.35}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        {renderStatusSvgPath(key)}
      </svg>
    </span>
  );
}
