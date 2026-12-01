import { useEffect, useRef, useState, type CSSProperties, type ReactElement } from "react";
import {
  createPatrolState,
  isPatrolSettled,
  stepPatrol,
  type PatrolState,
  type WalkerId,
} from "./pet-patrol";
import type { AuraPhase } from "./prism-aura";
import { flashAttribute } from "./prism-motion";

/*
 * 趴在输入框上沿的像素宠物。造型参照 Obsidian Prism 的 Clawd 像素语法（16 列网格、
 * 无描边、1×2 竖瞳、暗部色 s），代码为本项目独立实现。
 * 空闲眨眼呼吸与打盹用 CSS 关键帧，生成时由 JS 步进巡逻并执行最小间距分离、碰面掉头与撑跳越过。
 */

type PetId = "clawd" | "cat" | "crystal";
type Mood = "idle" | "sleep" | "busy";
type Eyes = "open" | "shut" | "happy";

const PX = 3;
const SYMBOL_PX = 2;
const SLEEP_AFTER_MS = 20_000;
const HAPPY_MS = 1800;
/** 换会话的潜下-蹦出总时长，和 prism.css 的 prism-pet-hop 对齐（含最大错峰延迟）。 */
const HOP_MS = 1100;
const DAYPART_CHECK_MS = 10 * 60_000;
let lastPetSessionKey: string | null = null;

const PALETTES: Record<PetId, Readonly<Record<string, string>>> = {
  clawd: { "#": "#d97757", s: "#bf684c", o: "#141413" },
  cat: { "#": "#947fd6", s: "#735eb5", o: "#141413" },
  crystal: {
    E: "#d6e8ff",
    A: "#3d8bff",
    K: "#9b72f2",
    C: "#2753a8",
    z: "#756f69",
    Z: "#232120",
  },
};

// 身体帧不含眼睛，眼睛按状态叠加，空闲时单独成组做眨眼动画。
const CLAWD_STAND = [
  "..############..",
  "..############..",
  "..############..",
  "..############..",
  "..############..",
  "################",
  "################",
  "..############..",
];
const CLAWD_LEGS = {
  stand: ["...#.#....#.#...", "...#.#....#.#..."],
  walkA: ["...#.s....#.s...", "...#......#....."],
  walkB: ["...s.#....s.#...", ".....#......#..."],
};
const CLAWD_SLEEP = [
  "................",
  "................",
  "..ssssssssssss..",
  ".##############.",
  ".##############.",
  ".##############.",
  "################",
  "################",
  ".##############.",
  ".##############.",
];

const CAT_STAND = [
  "..#..........#..",
  "..##........##..",
  "..############..",
  "..############..",
  "..############.s",
  "..############.#",
  "..############.#",
  "..##############",
  "..############..",
];
const CAT_SWAY_TAIL = [
  "..#..........#..",
  "..##........##..",
  "..############..",
  "..############..",
  "..############.#",
  "..############.#",
  "..############s#",
  "..#############.",
  "..############..",
];
const CAT_SLEEP = [
  "................",
  "................",
  "................",
  "..#..........#..",
  "..##........##..",
  "..ssssssssssss..",
  ".##############.",
  ".###############",
  ".###############",
  ".#############s#",
  ".##############.",
];

const CRYSTAL = [
  "....E...",
  "...EAK..",
  ".E.EAK..",
  ".AKAAK.E",
  ".AKCAKAK",
  ".CKCCKKC",
  ".zZZZKKz",
  "ZZZzZZZZ",
  ".ZZZZZZ.",
];

/** 每种状态的眼睛像素坐标 [x, y]，y 相对整帧。 */
function eyePixels(id: "clawd" | "cat", eyes: Eyes, sleeping: boolean): [number, number][] {
  if (sleeping) {
    return id === "clawd"
      ? [
          [3, 5],
          [4, 5],
          [11, 5],
          [12, 5],
        ]
      : [
          [3, 7],
          [4, 7],
          [11, 7],
          [12, 7],
        ];
  }
  const top = id === "clawd" ? 2 : 4;
  if (eyes === "shut") {
    return [
      [3, top + 1],
      [4, top + 1],
      [11, top + 1],
      [12, top + 1],
    ];
  }
  if (eyes === "happy") {
    return [
      [4, top],
      [11, top],
      [3, top + 1],
      [5, top + 1],
      [10, top + 1],
      [12, top + 1],
    ];
  }
  return [
    [4, top],
    [4, top + 1],
    [11, top],
    [11, top + 1],
  ];
}

// 像素表情：r 红、p 粉、y 黄、b 蓝、w 白。
const SYMBOLS: Record<string, { rows: readonly string[]; color: string }> = {
  "!": { rows: [".r.", ".r.", ".r.", "...", ".r."], color: "#ff5a5a" },
  "?": { rows: [".kkk.", "k...k", "...k.", "..k..", ".....", "..k.."], color: "#ffd166" },
  "♪": { rows: ["..kk.", "..k.k", "..k..", "kkk..", "kk..."], color: "#8fd8ff" },
  "♥": { rows: [".k.k.", "kkkkk", ".kkk.", "..k.."], color: "#ff6fa8" },
  "+": { rows: ["..k..", "..k..", "kkkkk", "..k..", "..k.."], color: "#ffd166" },
};
const EMOTES = Object.keys(SYMBOLS);
const ZZZ = ["kkkk", "..k.", ".k..", "kkkk"];

const PETS: readonly {
  id: PetId;
  homeX: number;
  delay: number;
}[] = [
  // 从左到右：Clawd、猫、水晶（homeX 为相对右上角锚点的水平位移，向左为负）。
  { id: "clawd", homeX: -128, delay: 0 },
  { id: "cat", homeX: -64, delay: 0.35 },
  { id: "crystal", homeX: 0, delay: 0.7 },
];

function isWalkerId(id: PetId): id is WalkerId {
  return id === "clawd" || id === "cat";
}

interface PixelPetsProps {
  readonly busy: boolean;
  /** 输入框里有内容或正在输入：宠物醒着看你。 */
  readonly attentive: boolean;
  /** 输入框辉光相位：宠物跟着对开始、完成和出错做反应。 */
  readonly phase: AuraPhase;
  /** 当前会话标识（新建页为空）：切换会话时宠物潜下去再从新会话里蹦出来。 */
  readonly sessionKey: string;
}

export function PixelPets({ busy, attentive, phase, sessionKey }: PixelPetsProps) {
  const [sleeping, setSleeping] = useState(false);
  const [happy, setHappy] = useState(false);
  const [returning, setReturning] = useState(false);
  const [emotes, setEmotes] = useState<Partial<Record<PetId, { symbol: string; key: number }>>>({});
  const stageRef = useRef<HTMLDivElement>(null);
  const petRefs = useRef<Partial<Record<WalkerId, HTMLButtonElement | null>>>({});
  const patrolRef = useRef<PatrolState>(createPatrolState());
  const timers = useRef(new Map<string, number>());
  const daypart = useDaypart();

  const later = (key: string, ms: number, run: () => void) => {
    window.clearTimeout(timers.current.get(key));
    timers.current.set(key, window.setTimeout(run, ms));
  };

  // 一段时间没有生成也没有输入就打盹。
  useEffect(() => {
    if (busy || attentive) {
      setSleeping(false);
      return undefined;
    }
    const timer = window.setTimeout(() => setSleeping(true), SLEEP_AFTER_MS);
    return () => window.clearTimeout(timer);
  }, [busy, attentive]);

  // 生成时驱动 JS 巡逻；结束后平滑走回初始站位再停帧，空闲时 0 开销。
  useEffect(() => {
    const applyDom = (state: PatrolState, active: boolean) => {
      for (const walker of state.walkers) {
        const el = petRefs.current[walker.id];
        if (!el) continue;
        el.style.setProperty("--pet-x", `${walker.x.toFixed(1)}px`);
        el.style.setProperty("--pet-y", `${walker.y}px`);
        el.dataset.facing = walker.dir > 0 ? "right" : "left";
        const leaping = walker.leap !== null;
        if (leaping) el.dataset.leaping = "";
        else delete el.dataset.leaping;
        const moving =
          active &&
          !leaping &&
          walker.pauseMs <= 0 &&
          (busy || Math.abs(walker.x - walker.homeX) > 0.5);
        if (moving) el.dataset.walking = "";
        else delete el.dataset.walking;
      }
    };

    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reducedMotion) {
      patrolRef.current = createPatrolState();
      applyDom(patrolRef.current, false);
      setReturning(false);
      return undefined;
    }

    if (!busy && isPatrolSettled(patrolRef.current)) {
      applyDom(patrolRef.current, false);
      setReturning(false);
      return undefined;
    }

    setReturning(!busy);
    let rafId = 0;
    let lastTime = performance.now();

    const tick = (now: number) => {
      const dtMs = now - lastTime;
      lastTime = now;
      const stageWidth = stageRef.current?.parentElement?.clientWidth ?? 440;
      stepPatrol(patrolRef.current, dtMs, { busy, stageWidth });

      if (!busy && isPatrolSettled(patrolRef.current)) {
        applyDom(patrolRef.current, false);
        setReturning(false);
        return;
      }

      applyDom(patrolRef.current, true);
      rafId = window.requestAnimationFrame(tick);
    };

    applyDom(patrolRef.current, true);
    rafId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(rafId);
  }, [busy]);

  const emote = (id: PetId, symbol?: string) => {
    setSleeping(false);
    const chosen = symbol ?? EMOTES[Math.floor(Math.random() * EMOTES.length)]!;
    setEmotes((current) => ({ ...current, [id]: { symbol: chosen, key: Date.now() } }));
    later(`emote-${id}`, 1600, () =>
      setEmotes((current) => {
        const next = { ...current };
        delete next[id];
        return next;
      }),
    );
  };

  // 只对同一会话内的跳变做反应（相位由 prism-aura 判定），切换会话不会误冒表情。
  // 开始冒感叹号；完成眯眼笑、冒爱心和音符，长任务完成一起蹦起来；出错冒问号并抖一下。
  useEffect(() => {
    if (
      phase !== "start" &&
      phase !== "complete" &&
      phase !== "complete-long" &&
      phase !== "error"
    ) {
      return;
    }
    if (phase === "complete" || phase === "complete-long") {
      setHappy(true);
      later("happy", HAPPY_MS, () => setHappy(false));
    }
    const symbolFor = (id: PetId): string => {
      if (phase === "start") return "!";
      if (phase === "error") return "?";
      return id === "cat" ? "♥" : id === "clawd" ? "♪" : "+";
    };
    PETS.forEach((pet, index) => {
      later(`react-${pet.id}`, index * 180, () => emote(pet.id, symbolFor(pet.id)));
    });
  }, [phase]);

  // 换会话：潜下去再蹦出来，像是跟着跳进了新的会话。输入框按会话重新挂载，
  // 所以用模块级变量记住上一个会话；应用刚启动的第一次挂载不播。
  useEffect(() => {
    if (!sessionKey) return;
    const previous = lastPetSessionKey;
    lastPetSessionKey = sessionKey;
    if (previous !== null && previous !== sessionKey) {
      flashAttribute(stageRef.current, "data-hop", HOP_MS);
    }
  }, [sessionKey]);

  useEffect(() => {
    const pending = timers.current;
    return () => {
      for (const timer of pending.values()) window.clearTimeout(timer);
    };
  }, []);

  const mood: Mood = busy ? "busy" : sleeping ? "sleep" : "idle";
  const walkingLegs = busy || returning;

  return (
    <div
      ref={stageRef}
      className="prism-pets"
      data-mood={mood}
      data-phase={phase}
      data-daypart={daypart}
      aria-hidden="true"
    >
      <HabitatSky daypart={daypart} />
      {PETS.map((pet) => {
        const current = emotes[pet.id];
        const eyes: Eyes = happy || current?.symbol === "♥" ? "happy" : "open";
        const walkerId = isWalkerId(pet.id) ? pet.id : null;
        return (
          <button
            key={pet.id}
            ref={
              walkerId
                ? (node) => {
                    petRefs.current[walkerId] = node;
                  }
                : undefined
            }
            type="button"
            tabIndex={-1}
            className={`prism-pet prism-pet--${pet.id}`}
            data-emote={current ? "" : undefined}
            style={
              {
                "--pet-home-x": `${pet.homeX}px`,
                "--pet-delay": `${pet.delay}s`,
              } as CSSProperties
            }
            onClick={() => emote(pet.id)}
          >
            <span className="prism-pet__body">
              <PetFrames id={pet.id} mood={mood} eyes={eyes} walking={walkingLegs} />
            </span>
            {current ? (
              <span key={current.key} className="prism-pet__emote">
                <PixelGrid
                  rows={SYMBOLS[current.symbol]!.rows}
                  palette={{ k: SYMBOLS[current.symbol]!.color, r: SYMBOLS[current.symbol]!.color }}
                  px={SYMBOL_PX}
                />
              </span>
            ) : mood === "sleep" && pet.id !== "crystal" ? (
              <span className="prism-pet__zzz">
                {[0, 1, 2].map((index) => (
                  <span key={index}>
                    <PixelGrid rows={ZZZ} palette={{ k: "#a8b8ff" }} px={index === 2 ? 2 : 1.5} />
                  </span>
                ))}
              </span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}

function PetFrames({
  id,
  mood,
  eyes,
  walking,
}: {
  id: PetId;
  mood: Mood;
  eyes: Eyes;
  walking: boolean;
}) {
  if (id === "crystal") {
    return <PixelGrid rows={CRYSTAL} palette={PALETTES.crystal} px={PX} />;
  }
  const palette = PALETTES[id];
  if (mood === "sleep" && !walking) {
    const rows = id === "clawd" ? CLAWD_SLEEP : CAT_SLEEP;
    return <PixelGrid rows={rows} palette={palette} px={PX} eyes={eyePixels(id, "shut", true)} />;
  }
  const eyePx = eyePixels(id, eyes, false);
  const blink = eyes === "open";
  // 两帧交替：走动时是左右迈腿，空闲时猫尾巴摇摆。
  const frameA =
    id === "clawd"
      ? [...CLAWD_STAND, ...(walking ? CLAWD_LEGS.walkA : CLAWD_LEGS.stand)]
      : [...CAT_STAND, ...(walking ? CLAWD_LEGS.walkA : CLAWD_LEGS.stand)];
  const frameB =
    id === "clawd"
      ? [...CLAWD_STAND, ...(walking ? CLAWD_LEGS.walkB : CLAWD_LEGS.stand)]
      : [...CAT_SWAY_TAIL, ...(walking ? CLAWD_LEGS.walkB : CLAWD_LEGS.stand)];
  return (
    <span className="prism-pet__frames">
      <PixelGrid
        className="prism-pet__frame-a"
        rows={frameA}
        palette={palette}
        px={PX}
        eyes={eyePx}
        blink={blink}
      />
      <PixelGrid
        className="prism-pet__frame-b"
        rows={frameB}
        palette={palette}
        px={PX}
        eyes={eyePx}
        blink={blink}
      />
    </span>
  );
}

interface PixelGridProps {
  readonly rows: readonly string[];
  readonly palette: Readonly<Record<string, string>>;
  readonly px: number;
  readonly eyes?: readonly [number, number][];
  readonly blink?: boolean;
  readonly className?: string;
}

function PixelGrid({ rows, palette, px, eyes, blink, className }: PixelGridProps) {
  const width = Math.max(...rows.map((row) => row.length));
  const height = rows.length;
  const body: ReactElement[] = [];
  rows.forEach((row, y) => {
    [...row].forEach((char, x) => {
      const fill = palette[char];
      if (fill)
        body.push(<rect key={`${x}-${y}`} x={x} y={y} width={1.02} height={1.02} fill={fill} />);
    });
  });
  return (
    <svg
      className={className}
      // 全局 svg 规则固定 16px，用内联尺寸覆盖。
      style={{ width: width * px, height: height * px }}
      viewBox={`0 0 ${width} ${height}`}
      shapeRendering="crispEdges"
    >
      <g>{body}</g>
      {eyes ? (
        <g className={blink ? "prism-pet__eyes prism-pet__eyes--blink" : "prism-pet__eyes"}>
          {eyes.map(([x, y]) => (
            <rect
              key={`${x}-${y}`}
              x={x}
              y={y}
              width={1.02}
              height={1.02}
              fill={palette.o ?? "#141413"}
            />
          ))}
        </g>
      ) : null}
    </svg>
  );
}

// ---- 昼夜栖息地 ------------------------------------------------------------

export type Daypart = "dawn" | "day" | "dusk" | "night";

/** 按本地时间分四段：清晨 5-8 点、白天 8-17 点、黄昏 17-20 点、夜里 20-5 点。 */
export function daypartAt(hour: number): Daypart {
  if (hour >= 5 && hour < 8) return "dawn";
  if (hour >= 8 && hour < 17) return "day";
  if (hour >= 17 && hour < 20) return "dusk";
  return "night";
}

/** 十分钟看一次钟就够了，跨段时才触发重渲染。 */
function useDaypart(): Daypart {
  const [daypart, setDaypart] = useState(() => daypartAt(new Date().getHours()));
  useEffect(() => {
    const timer = window.setInterval(
      () => setDaypart(daypartAt(new Date().getHours())),
      DAYPART_CHECK_MS,
    );
    return () => window.clearInterval(timer);
  }, []);
  return daypart;
}

const SKY_PALETTE = {
  X: "#f5e6a8",
  s: "#cdb26a",
  y: "#ffd166",
  Y: "#ffb84d",
  r: "#ff8a6b",
  w: "#fff4c2",
};
const MOON = ["..XXX..", ".XXs...", "XXs....", "XX.....", "XXs....", ".XXs...", "..XXX.."];
const SUN = ["...y...", ".y.Y.y.", "..YYY..", "yYYYYYy", "..YYY..", ".y.Y.y.", "...y..."];
const DUSK_SUN = ["..rrr..", ".rYYYr.", "rYYYYYr", "......."];
const STAR = [".w.", "www", ".w."];

/** 宠物头顶的天色道具：白天太阳、黄昏落日和第一颗星、夜里月亮和星星。 */
function HabitatSky({ daypart }: { daypart: Daypart }) {
  return (
    <span className="prism-pets__sky" data-daypart={daypart}>
      {daypart === "night" ? (
        <span className="prism-sky__body prism-sky__body--moon">
          <PixelGrid rows={MOON} palette={SKY_PALETTE} px={SYMBOL_PX} />
        </span>
      ) : daypart === "dusk" ? (
        <span className="prism-sky__body prism-sky__body--setting">
          <PixelGrid rows={DUSK_SUN} palette={SKY_PALETTE} px={SYMBOL_PX} />
        </span>
      ) : (
        <span className="prism-sky__body prism-sky__body--sun">
          <PixelGrid rows={SUN} palette={SKY_PALETTE} px={SYMBOL_PX} />
        </span>
      )}
      {daypart === "night" || daypart === "dusk"
        ? (daypart === "night" ? [0, 1, 2] : [0]).map((index) => (
            <span key={index} className={`prism-sky__star prism-sky__star--${index}`}>
              <PixelGrid rows={STAR} palette={SKY_PALETTE} px={1.5} />
            </span>
          ))
        : null}
    </span>
  );
}
