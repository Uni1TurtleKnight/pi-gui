import { useId } from "react";

/** 首页问候前的四角星芒，蓝紫粉渐变。 */
export function PrismSparkIcon() {
  const id = useId();
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <defs>
        <linearGradient id={id} x1="2" y1="22" x2="22" y2="2" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#3cc7f5" />
          <stop offset="0.45" stopColor="#5b7cff" />
          <stop offset="0.75" stopColor="#a970ff" />
          <stop offset="1" stopColor="#ff4fb8" />
        </linearGradient>
      </defs>
      <path
        fill={`url(#${id})`}
        d="M12 1.5c.6 5.6 4.9 9.9 10.5 10.5-5.6.6-9.9 4.9-10.5 10.5C11.4 16.9 7.1 12.6 1.5 12 7.1 11.4 11.4 7.1 12 1.5Z"
      />
    </svg>
  );
}
