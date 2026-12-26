import { useId } from "react";
import { svgScale, type InkCut } from "@tau/ink";

export function plainInk(path: string, fixed: boolean, fill: string, opacity: number) {
  return (
    <path
      transform={fixed ? undefined : `scale(${svgScale})`}
      d={path}
      fill={fill}
      fillOpacity={opacity}
    />
  );
}

export function InkPath({
  path,
  fixed,
  left,
  top,
  width,
  height,
  fill,
  opacity,
  cuts,
}: {
  path: string;
  fixed: boolean;
  left: number;
  top: number;
  width: number;
  height: number;
  fill: string;
  opacity: number;
  cuts: InkCut[];
}) {
  const mask = "ink-" + useId().replace(/:/g, "");
  const ink = plainInk(path, fixed, fill, opacity);
  if (!cuts.length) return ink;
  return (
    <>
      <mask
        id={mask}
        maskUnits="userSpaceOnUse"
        x={left - 1}
        y={top - 1}
        width={width + 2}
        height={height + 2}
      >
        <rect x={left - 1} y={top - 1} width={width + 2} height={height + 2} fill="white" />
        {cuts.map(({ points, radius, transform }, i: number) => (
          <g
            key={i}
            transform={
              transform
                ? `matrix(${transform.a} 0 0 ${transform.d} ${transform.e} ${transform.f})`
                : undefined
            }
          >
            {points.length === 1 ? (
              <circle cx={points[0][0]} cy={points[0][1]} r={radius} fill="black" />
            ) : (
              <polyline
                points={points.join(" ")}
                stroke="black"
                strokeWidth={radius * 2}
                fill="none"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            )}
          </g>
        ))}
      </mask>
      <g mask={`url(#${mask})`}>{ink}</g>
    </>
  );
}
