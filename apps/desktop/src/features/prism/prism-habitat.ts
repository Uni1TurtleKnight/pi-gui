/*
 * 右侧角落的栖息地摆件：一个固定落地的 8 列像素小物件，按本地时间从不同摆件池里挑一个。
 * 思路参照 Obsidian Prism 的 habitat prop（按时段换摆件、发光的摆件带柔光），
 * 造型和选取逻辑为本项目独立实现，没有取用对方的像素数据。
 */

export type HabitatMode =
  | "coffee"
  | "cactus"
  | "books"
  | "vinyl"
  | "crystal"
  | "lantern"
  | "lamp"
  | "starjar"
  | "candle"
  | "campfire";

export type HabitatPool = "morning" | "afternoon" | "evening" | "night";

/** 发光类型：暖色摆件带琥珀色柔光，棱镜类带蓝紫色；不发光的摆件没有光晕。 */
export type HabitatLight = "warm" | "prism";

export const HABITAT_LIGHT: Readonly<Partial<Record<HabitatMode, HabitatLight>>> = {
  lantern: "warm",
  lamp: "warm",
  candle: "warm",
  campfire: "warm",
  crystal: "prism",
  starjar: "prism",
};

const POOLS: Readonly<Record<HabitatPool, readonly HabitatMode[]>> = {
  morning: ["coffee", "cactus", "books"],
  afternoon: ["cactus", "coffee", "books", "vinyl", "crystal"],
  evening: ["lantern", "lamp", "starjar", "candle", "vinyl"],
  night: ["lamp", "lantern", "candle", "campfire", "crystal", "starjar"],
};

/** 21 点到次日 6 点算夜里，之后 11 点前早晨，17 点前下午，其余傍晚。 */
export function habitatPoolAt(hour: number): HabitatPool {
  if (hour >= 21 || hour < 6) return "night";
  if (hour < 11) return "morning";
  if (hour < 17) return "afternoon";
  return "evening";
}

/**
 * 同一小时内稳定地选同一个摆件，跨小时才换；seed 让每次启动的搭配略有不同。
 */
export function pickHabitat(now: Date, seed: number): HabitatMode {
  const pool = POOLS[habitatPoolAt(now.getHours())];
  const day = Math.floor(now.getTime() / 86_400_000);
  return pool[Math.abs(day * 7 + now.getHours() + seed) % pool.length]!;
}

export const HABITAT_PALETTE: Readonly<Record<string, string>> = {
  // 水晶沿用原来的配色。
  E: "#d6e8ff",
  A: "#3d8bff",
  K: "#9b72f2",
  C: "#2753a8",
  z: "#756f69",
  Z: "#232120",
  W: "#f6efe2",
  D: "#cfc6b6",
  B: "#8b5e3c",
  b: "#5e3f27",
  G: "#6cbf6a",
  g: "#3f8f4f",
  P: "#ff8fa8",
  Y: "#ffd166",
  O: "#e8954a",
  R: "#e0574c",
  F: "#ff7a2f",
  V: "#fff1c2",
  S: "#8b95a7",
  m: "rgba(236, 231, 222, 0.85)",
  Q: "#45434c",
  q: "#767481",
  l: "rgba(160, 200, 255, 0.26)",
};

/** 每个摆件都是 8 列宽，底部对齐。 */
export const HABITAT_SPRITES: Readonly<Record<HabitatMode, readonly string[]>> = {
  crystal: [
    "....E...",
    "...EAK..",
    ".E.EAK..",
    ".AKAAK.E",
    ".AKCAKAK",
    ".CKCCKKC",
    ".zZZZKKz",
    "ZZZzZZZZ",
    ".ZZZZZZ.",
  ],
  coffee: [
    "...m.m..",
    "..m.m...",
    ".WWWWWW.",
    ".WWWWWWW",
    ".WWWWW.W",
    ".WWWWWWW",
    ".WWWWWW.",
    "DDDDDDDD",
  ],
  cactus: [
    "...PP...",
    "...GG...",
    ".G.GG.G.",
    ".G.GG.G.",
    ".GGGGGG.",
    "...gG...",
    "..BBBB..",
    ".BBBBBB.",
    "..bbbb..",
  ],
  books: ["..RRRRR.", "..RYYYR.", ".AAAAAAA", ".AEEEEAA", "GGGGGGG.", "GDDDDDG."],
  vinyl: [
    "..QQQQ..",
    ".QQqqQQ.",
    "QQqQQQQQ",
    "QQQYYQQQ",
    "QQQYYQQQ",
    "QQQQQQQQ",
    ".QQQQqQ.",
    "..QQQQ..",
    "..BBBB..",
  ],
  lantern: [
    "...zz...",
    "..z..z..",
    "..bbbb..",
    ".bYVVYb.",
    ".bVVVVb.",
    ".bYVVYb.",
    "..bbbb..",
    ".bbbbbb.",
  ],
  lamp: [
    "..OOOO..",
    ".OOOOOO.",
    "OOOOOOOO",
    "..VVVV..",
    "....S...",
    "....S...",
    "...SSS..",
    "..SSSSS.",
  ],
  candle: [
    "....V...",
    "...FYF..",
    "....Z...",
    "..WWWW..",
    "..WDWW..",
    "..WWWD..",
    ".BBBBBB.",
    "..BBBB..",
  ],
  campfire: ["....V...", "...FVF..", "..FYVYF.", ".FFYVYFF", "..FFYFF.", "BBbBBbBB", ".bBbbBb."],
  starjar: [
    "..zzzz..",
    ".llllll.",
    "lEllllYl",
    "llllKlll",
    "lYlllEll",
    "llEllllK",
    ".llllll.",
    ".zzzzzz.",
  ],
};

/** 点击摆件：换成当前时段摆件池里的下一个，方便想看看其他摆件时手动切换。 */
export function nextHabitat(now: Date, current: HabitatMode): HabitatMode {
  const pool = POOLS[habitatPoolAt(now.getHours())];
  const index = pool.indexOf(current);
  return pool[(index + 1) % pool.length]!;
}
