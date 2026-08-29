/* ============================================================
 元素風暴 — 遊戲層（elemental-storm.js）
 建立：2026-08-28

 這一支是「自己寫的薄 App」：
   - 上游 Elemental Sandbox 的 core/App.js 跟 HUD／LoadingScreen／CharacterController
     綁死十幾處，改作它會沒完沒了，所以只抄它的組裝順序與每幀更新次序，
     子系統一律從 lib/elemental/elemental.bundle.js 取用（vendored，不改）。
   - 不載角色（AssetLoader / CharacterController / ContactShadows 全部不進場），
     施法原點改成場中固定的法陣。
   - 不載 HDRI：改用 RoomEnvironment + PMREMGenerator 產生程序化環境光，
     並補上兩個破口（見 _setupEnvironment 的註解）。
   - 命中偵測在上游完全不存在，整套判定寫在本檔（SKILLS 常數表 + _resolveHits）。

 對外只有兩個匯出：
   isWebGL2Supported()  — 頁面先問，不支援就顯示 2D 版導引，不要讓畫面白掉
   createGame(options)  — 建立遊戲實例
============================================================ */

import {
  THREE,
  Renderer,
  Time,
  CameraRig,
  frame,
  LAYER,
  Environment,
  Ground,
  DustMotes,
  ParticleEngine,
  LightPool,
  DecalSystem,
  FissureSystem,
  BurstSystem,
  BurstMode,
  CameraShake,
  ScreenFlash,
  AbilityManager,
  AbilityPhase,
  PostProcessing,
  InputManager,
  AimController,
  settings,
  ELEMENTS,
  RoomEnvironment,
  FireAbility,
  WaterAbility,
  EarthAbility,
  WindAbility,
  ArcPath,
  installLegacySettings,
  EagleAbility,
  installEagleSettings
} from '../lib/elemental/elemental.bundle.js';

/* ================= 玩法常數（任務書 §三 的玩法契約） ================= */

const ROUND_SECONDS = 60;      // 一局秒數
const COMBO_WINDOW = 1.5;      // 連擊有效時間（秒）：這段時間內沒有新命中就歸零
const COMBO_RATE = 0.05;       // 每 1 連擊的傷害加成
const COMBO_MAX_MULT = 3;      // 連擊加成上限（倍）
const KILL_BONUS = 200;        // 擊破額外得分

const TARGET_HP_BASE = 150;    // 靶血量 = TARGET_HP_BASE + TARGET_HP_STEP × 關卡
const TARGET_HP_STEP = 60;
const TARGET_SPEED_BASE = 2.2; // 靶移動速度（公尺／秒）
const TARGET_SPEED_STEP = 0.35;
const TARGET_SPEED_MAX = 6.0;  // 速度上限：關卡再高也不會變成打不到
const TARGET_HIT_RADIUS = 0.9; // 靶的碰撞半徑（比視覺略小一點，寧可讓玩家覺得公平）
const MAX_TARGETS = 2;         // 場上同時最多 2 隻
const TWO_TARGET_LEVEL = 3;    // 到這一關開始固定 2 隻

const ARENA_INNER = 5.5;       // 靶活動範圍（以法陣為圓心的環），內圈
const ARENA_OUTER = 12.5;      // 外圈
const TARGET_BASE_Y = 1.25;    // 靶的浮空高度

/* 後端上限（伺服器端）：超過會整局被退件，前端先夾住 */
const SCORE_CAP = 99999;
const KILL_CAP = 99;
const COMBO_CAP = 300;

/* ================= 技能表 =================
   damage / cooldown 為任務書定案值；radius 是本層自訂的命中半徑（上游沒有碰撞概念）。
   shape 決定每幀拿技能的哪一段幾何去比：
     front — 這一幀的鋒面掃過的線段（上一幀位置 → 這一幀位置），
             雷擊 105 m/s、光束 150 m/s，只比單點會整幀跳過靶
     line  — 施法原點 → 目前鋒面的整條線（光束是持續型的一整條）
     zone  — 落點為圓心的圓（遠端圓形指示器那兩招）
   tick   — 只有光束有：每 0.25 秒結算一次，每次結算對每隻靶最多算 1 次命中 */
const SKILLS = {
  ice: { key: '1', name: '冰晶槍', accent: '#5fd0ff', damage: 30, cooldown: 1.2, radius: 2.0, shape: 'front', tick: 0, burst: BurstMode.FROST },
  thunder: { key: '2', name: '雷霆槍', accent: '#7fb4ff', damage: 25, cooldown: 1.5, radius: 2.2, shape: 'front', tick: 0, burst: BurstMode.STORM },
  meteor: { key: '3', name: '隕石落', accent: '#ff8a3c', damage: 60, cooldown: 2.5, radius: 3.2, shape: 'front', tick: 0, burst: BurstMode.FIRE },
  beam: { key: '4', name: '新星光束', accent: '#7ff0ff', damage: 15, cooldown: 3.0, radius: 1.8, shape: 'line', tick: 0.25, burst: BurstMode.AIR },
  snare: { key: '5', name: '電光囚籠', accent: '#a98bff', damage: 20, cooldown: 2.0, radius: 4.4, shape: 'zone', tick: 0, burst: BurstMode.STORM },
  glacier: { key: '6', name: '冰河王冠', accent: '#8ee8ff', damage: 45, cooldown: 3.0, radius: 4.6, shape: 'zone', tick: 0, burst: BurstMode.FROST },
  /* --- 第七～十招走上游「封存」的舊實作（src/legacy/），不是現役 AbilityManager 那六招 ---
     accent 取自上游 archive/config/legacySettings.js 的 ELEMENT_META。
     shape 依各招的演出形態挑：
       ball  — 飛行體（火球、浪頭），判定跟著頭部當下位置跑（三維掃掠球）
       front — 貼地推進（地殼、氣流），判定用這一幀鋒面掃過的線段（XZ）
     vortex — 只有風有：龍捲收尾期間改用範圍判定，並每 tick 秒重開一次計數
              （比照光束的持續型作法），否則龍捲站在那裡 1.6 秒卻只能打 1 下。 */
  fire: { key: '7', name: '烈焰彈', accent: '#ff6a1a', damage: 55, cooldown: 2.8, radius: 3.0, shape: 'ball', tick: 0, burst: BurstMode.FIRE },
  water: { key: '8', name: '怒濤衝', accent: '#31b6ff', damage: 40, cooldown: 2.2, radius: 3.4, shape: 'ball', tick: 0, burst: BurstMode.WATER },
  earth: { key: '9', name: '裂地柱', accent: '#b98a4d', damage: 75, cooldown: 3.6, radius: 3.2, shape: 'front', tick: 0, burst: BurstMode.EARTH },
  // 颶風捲的平衡（keith 2026-08-29 拍板，Fable 定值）：原本 damage 35 ＋ 龍捲每 0.4 秒吸一段、
  // 站 1.6 秒可吸 4 段 → 單發最高約 190 傷，比最重的裂地柱（75）還高一倍多。
  // 改 damage 25 ＋ tick 0.8（可吸 2 段）→ 單發最高 25×3 = 75，與裂地柱同級；
  // 冷卻拉到 3.5 秒作為重招的代價。收尾鏡頭 finaleFocus 維持 0.55（那要真人看，不盲調）。
  wind: { key: '0', name: '颶風捲', accent: '#c9f0ff', damage: 25, cooldown: 3.5, radius: 2.6, shape: 'front', tick: 0, burst: BurstMode.AIR,
    vortex: { radius: 3.2, tick: 0.8 }, finaleFocus: 0.55 },
  /* --- 第十一招是本專案原創（src/custom/），不是移植上游的東西 ---
     機制完全照抄飛行體那一套（PathAbility＋ArcPath＋shape:'ball' 三維掃掠球），
     自製的只有幾何與材質。平衡定位＝快速單體：傷害 40、冷卻 2.2 秒，
     落在怒濤衝（40／2.2）同級、冰河王冠（45）之下，不破壞現有傷害帶。
     命中半徑 2.2 比火球（3.0）小：鷹的翼展 2.9 公尺，判定不該比看起來的還寬。 */
  eagle: { key: 'Q', name: '光之鷹', accent: '#4fe6ff', damage: 40, cooldown: 2.2, radius: 2.2, shape: 'ball', tick: 0, burst: BurstMode.AIR }
};

/* 技能列與鍵盤的順序＝現役六招（上游 ELEMENTS）＋ 封存復活的四招 ＋ 自製的第十一招。
   ELEMENTS 是 vendored 匯出，不能改，所以在這一層自己接下去。

   兩份清單刻意分開，不是為了好看：`src/legacy/**` 是移植自上游 MIT 專案的封存
   實作，`src/custom/**` 是 pumo 自己的著作，授權責任不同，程式裡要一眼看得出來。
   下面的自管池（生成／update／回收／預熱／預算）兩邊共用同一套，
   因為它們都繼承 PathAbility，對池來說沒有差別——所以用 PATH_* 這個中性的名字。 */
const LEGACY_ORDER = ['fire', 'water', 'earth', 'wind'];   // 移植自上游封存
const CUSTOM_ORDER = ['eagle'];                            // 本專案原創
const PATH_ORDER = LEGACY_ORDER.concat(CUSTOM_ORDER);
const SKILL_ORDER = ELEMENTS.concat(PATH_ORDER);

/* 自管招式的建構子對照表。這五個都繼承 PathAbility（吃 spawn(curve)），
   跟現役 AbilityManager 的 Ability（吃 spawn(origin, direction, distance)）不相容，
   所以整組在遊戲層自管，見「自管技能池」那一段。 */
const PATH_TYPES = {
  fire: FireAbility,
  water: WaterAbility,
  earth: EarthAbility,
  wind: WindAbility,
  eagle: EagleAbility
};

function isPathSkill(element) {
  return Object.prototype.hasOwnProperty.call(PATH_TYPES, element);
}

/* ================= 效能保護 ================= */

const PIXEL_RATIO_NORMAL = 1.5;  // 上限 1.5（上游是 1.75，這裡壓低）
// 流暢模式刻意壓到 1 以下：實測整套特效是 fill rate 吃緊（滿地半透明痕跡 ＋ 體積光影），
// 在 Intel UHD 730 上把 pixel ratio 從 1.0 降到 0.7 的效果比砍 draw call 明顯得多
// （同一段連打實測 25 fps → 46 fps）。畫面會略糊，但這是救場模式，且畫面上會告知玩家。
const PIXEL_RATIO_LOW = 0.75;    // 流暢模式
const FPS_LOW_THRESHOLD = 25;    // 低於這個 FPS
const FPS_LOW_WINDOWS = 3;       // 連續幾個 1 秒視窗都低於，就降級
const PARTICLE_SCALE_LOW = 0.6;  // 流暢模式的粒子量倍率
const MAX_ACTIVE_ABILITIES = 2;  // 同時最多 2 個技能實例（上游 MAX_CONCURRENT 是 4）
// 封存四招與自製的光之鷹都不歸 AbilityManager 管（它的池只認現役六招），
// 所以這一族自己一個上限。
const MAX_ACTIVE_PATH = 2;
// 兩邊合計的上限。自管招式全部上線後，若兩個預算各自為政，理論上可能同時
// 2 現役 ＋ 2 自管＝4 個實例在飛，弱機（Intel UHD 730、手機）會直接掉幀，
// 所以再壓一道合計上限，超過就退最舊的那一發（不分陣營，比 __castId）。
// 光之鷹納入同一個預算，不另外開額度。
const MAX_ACTIVE_TOTAL = 3;
// 首發預熱（見 _prewarmPath）：偷放一發跑幾幀，把最重的著色器編譯挪到載入階段。
// 起點壓在地板下方 400 公尺——正常鏡頭永遠拍不到，但 draw call 照樣送得出去。
const PREWARM_DEPTH = -400;
const PREWARM_FRAMES = 2;      // 兩幀就夠：第一幀編譯主體積、第二幀走扭曲層
const PREWARM_SPAN = 6;        // 預熱那一發的路徑長度（公尺），跟畫面無關
const MAX_DAMAGE_TEXTS = 14;     // 同時最多幾個傷害數字（DOM）
// 地面痕跡（焦痕／裂紋／漣漪）上限。上游 DecalSystem 沒有數量上限，靠 life 自然消失，
// 但那是「偶爾放一次」的沙盒；本頁連打 60 秒會累積到 500 片以上，每片都是獨立 draw call
// 又整片半透明疊在一起，實測 Intel UHD 730 會從 46 fps 掉到 9 fps。
const DECAL_BUDGET = 110;        // 一般模式
const DECAL_BUDGET_LOW = 55;     // 流暢模式
// 上游太陽光的 shadow map 是 4096²，而且本頁每幀都 needsUpdate＝每幀重畫一張 4096²
// 深度圖，手機 GPU／記憶體壓力最大宗就在這。流暢模式降到 1024²（記憶體 1/16）。
const SHADOW_MAP_LOW = 1024;

/* 目前的 pixel ratio 上限。GameRenderer.targetPixelRatio 讀它，
   所以降級時只要改這個變數再重新 setPixelRatio 即可。 */
let pixelRatioCap = PIXEL_RATIO_NORMAL;

/* ================= 狀態 ================= */

const STATE_IDLE = 'idle';
const STATE_PLAY = 'play';
const STATE_OVER = 'over';

/* 上游 InputManager 只發 Digit1～6（slot 0～5），第 7 格之後由 GameInput 自己補。
   KeyZ 留著當烈焰彈的備用鍵（火那一輪就有，不拿掉以免玩家的習慣被打斷）。
   第十一招（光之鷹）用 Q：1～9、0 已經用完，Q 不與現有的 KeyZ／Digit* 衝突。 */
const EXTRA_KEY_SLOTS = {
  Digit7: 6, KeyZ: 6,
  Digit8: 7,
  Digit9: 8,
  Digit0: 9,
  KeyQ: 10
};

/* ================= 共用暫存（避免每幀配置物件） ================= */

const _v3 = new THREE.Vector3();
const _v3b = new THREE.Vector3();
const _size = new THREE.Vector2();
const _color = new THREE.Color();

/* ================= 小工具 ================= */

/** 牆鐘毫秒。沒有 performance.now 的舊環境退回 Date.now（與 2D 版同一套寫法）。 */
function nowMs() {
  if (window.performance && window.performance.now) { return window.performance.now(); }
  return Date.now();
}

/** 三招都在地面上作用，命中一律只比水平面距離（靶是浮空的，比 3D 距離永遠打不到）。 */
function distXZ(ax, az, bx, bz) {
  const dx = ax - bx;
  const dz = az - bz;
  return Math.sqrt(dx * dx + dz * dz);
}

/** 點到線段的水平距離。線段退化成一點時自動變成點距離。 */
function distToSegmentXZ(px, pz, ax, az, bx, bz) {
  const abx = bx - ax;
  const abz = bz - az;
  const lenSq = abx * abx + abz * abz;
  if (lenSq < 1e-6) { return distXZ(px, pz, ax, az); }
  let t = ((px - ax) * abx + (pz - az) * abz) / lenSq;
  if (t < 0) { t = 0; } else if (t > 1) { t = 1; }
  return distXZ(px, pz, ax + abx * t, az + abz * t);
}

/** 點到線段的距離（三維）。飛行體的球形判定用：線段＝上一幀頭部 → 這一幀頭部。 */
function distToSegment3D(px, py, pz, ax, ay, az, bx, by, bz) {
  const abx = bx - ax;
  const aby = by - ay;
  const abz = bz - az;
  const lenSq = abx * abx + aby * aby + abz * abz;
  let t = 0;
  if (lenSq >= 1e-6) {
    t = ((px - ax) * abx + (py - ay) * aby + (pz - az) * abz) / lenSq;
    if (t < 0) { t = 0; } else if (t > 1) { t = 1; }
  }
  const dx = px - (ax + abx * t);
  const dy = py - (ay + aby * t);
  const dz = pz - (az + abz * t);
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }

/* ---- 技能名稱的文字色：把 accent 提亮到看得清楚為止 ----
   技能列的名稱原本直接用 accent 當文字色，但 accent 是「特效顏色」，
   不是為了在深色底上閱讀而挑的——烈焰彈的 #ff6a1a 在按鈕選取底色 #2f3d52 上
   對比只有 3.8:1，低於 WCAG AA 的 4.5:1。這裡不動 accent（特效還是那個顏色），
   只把「文字」那一份提亮：轉成 HSL 後逐步拉高明度，直到對比達標為止。 */
const SKILL_BTN_ACTIVE_BG = [0x2f, 0x3d, 0x52];   // .skill-btn.active 的背景
const SKILL_NAME_MIN_CONTRAST = 4.5;

function srgbToLinear(c) {
  const v = c / 255;
  return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
}

function relLuminance(rgb) {
  return 0.2126 * srgbToLinear(rgb[0]) + 0.7152 * srgbToLinear(rgb[1]) + 0.0722 * srgbToLinear(rgb[2]);
}

function contrastRatio(a, b) {
  const la = relLuminance(a);
  const lb = relLuminance(b);
  return la > lb ? (la + 0.05) / (lb + 0.05) : (lb + 0.05) / (la + 0.05);
}

function hexToRgb(hex) {
  const h = String(hex).replace('#', '');
  return [parseInt(h.substring(0, 2), 16), parseInt(h.substring(2, 4), 16), parseInt(h.substring(4, 6), 16)];
}

function rgbToHex(rgb) {
  let out = '#';
  for (let i = 0; i < 3; i++) {
    const v = clamp(Math.round(rgb[i]), 0, 255).toString(16);
    out += v.length < 2 ? '0' + v : v;
  }
  return out;
}

/** 保持色相與飽和度，只往白色方向混，直到對比達標（最多混到 88%）。 */
function readableAccent(hex) {
  const base = hexToRgb(hex);
  for (let mix = 0; mix <= 88; mix += 4) {
    const t = mix / 100;
    const candidate = [
      base[0] + (255 - base[0]) * t,
      base[1] + (255 - base[1]) * t,
      base[2] + (255 - base[2]) * t
    ];
    if (contrastRatio(candidate, SKILL_BTN_ACTIVE_BG) >= SKILL_NAME_MIN_CONTRAST) {
      return rgbToHex(candidate);
    }
  }
  return '#ffffff';
}

/** 排行榜以外的字串也一律逃脫（傷害數字是自己算的，但習慣不要破例）。 */
function escapeHtml(s) {
  return String(s === null || s === undefined ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/**
 * WebGL2 能力偵測。
 * three r185 只支援 WebGL2；偵測不到時頁面要顯示友善說明並導去 2D 版，
 * 不可以讓畫面白掉或丟出例外。
 */
export function isWebGL2Supported() {
  try {
    if (typeof window === 'undefined' || typeof document === 'undefined') { return false; }
    if (typeof window.WebGL2RenderingContext === 'undefined') { return false; }
    const probe = document.createElement('canvas');
    const gl = probe.getContext('webgl2');
    if (!gl) { return false; }
    // 立刻歸還 context，不要佔用瀏覽器有限的 WebGL context 名額
    const lose = gl.getExtension('WEBGL_lose_context');
    if (lose) { lose.loseContext(); }
    return true;
  } catch (err) {
    return false;
  }
}

/* ============================================================
   GameRenderer — 覆寫上游 Renderer 的兩個「整頁滿版」假設
   ① targetPixelRatio 上限 1.75 → 改成本檔的 pixelRatioCap（1.5 / 流暢模式 1.0）
   ② handleResize 寫死 window.innerWidth/Height → 本頁畫布是版面裡的一塊，改讀舞台盒
   兩者都用覆寫達成，不動 vendored 的 Renderer.js。
============================================================ */
class GameRenderer extends Renderer {
  constructor(canvas, measure) {
    super(canvas);
    this._measure = measure;
    // handleResize 在上游是建構式裡指派的箭頭函式屬性，這裡直接覆蓋掉；
    // 事件註冊發生在稍後的 onResize()，所以綁上去的會是這一份。
    this.handleResize = () => {
      const box = this._measure();
      this.gl.setPixelRatio(this.targetPixelRatio());
      this.gl.setSize(box.width, box.height, false);
      if (this._onResize) { this._onResize(box.width, box.height, this.gl.getPixelRatio()); }
    };
    // super() 已經用 window 尺寸設過一次，馬上用真正的舞台尺寸校正
    const box = measure();
    this.gl.setPixelRatio(this.targetPixelRatio());
    this.gl.setSize(box.width, box.height, false);
  }

  targetPixelRatio() {
    return Math.min(window.devicePixelRatio || 1, pixelRatioCap);
  }
}

/* ============================================================
   GameInput — 覆寫上游 InputManager 的 NDC 換算
   上游 _updatePointer 用 window.innerWidth/Height 換算（它的畫布是整頁滿版），
   本頁的畫布是版面裡的一塊，照抄會讓瞄準點整個偏掉。
   _onPointerDown / _onPointerMove 是箭頭函式屬性，但它們呼叫的是
   this._updatePointer（走原型鏈），所以子類別覆寫這一個方法就夠了。
============================================================ */
class GameInput extends InputManager {
  /**
   * 上游 InputManager 只認 Digit1～Digit6（第七招之後都是後來加的，它沒有）。
   * `_onKeyDown` 是類別欄位（箭頭函式）、又在父類別建構子裡就綁上 window，
   * 子類別覆寫不會生效，所以另外掛一個只管第 7～10 格的監聽器。
   * 第十招用 `0`（鍵盤上排 1234567890 的最後一顆），跟玩家的直覺一致。
   */
  constructor(dom) {
    super(dom);
    this._onKeyDownExtra = (event) => {
      if (event.repeat || !this.enabled) { return; }
      const target = event.target;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) { return; }
      const slot = EXTRA_KEY_SLOTS[event.code];
      if (slot !== undefined) { this.emit('action', 'ability', slot); }
    };
    window.addEventListener('keydown', this._onKeyDownExtra);
  }

  dispose() {
    window.removeEventListener('keydown', this._onKeyDownExtra);
    super.dispose();
  }

  _updatePointer(event) {
    const rect = this.dom.getBoundingClientRect();
    const width = rect.width > 0 ? rect.width : 1;
    const height = rect.height > 0 ? rect.height : 1;
    this.pointer.set(
      ((event.clientX - rect.left) / width) * 2 - 1,
      -((event.clientY - rect.top) / height) * 2 + 1
    );
  }
}

/* ============================================================
   Target — 程序化幾何的靶（不用任何外部模型）
   核心多面體（不透明、投影、走 WORLD 層）＋ 外殼線框與地面環（走 VFX 層），
   血條與傷害數字是 HTML overlay，由 Game 統一投影定位。
============================================================ */
class Target {
  constructor(id, level, accentHex) {
    this.id = id;
    this.maxHp = TARGET_HP_BASE + TARGET_HP_STEP * level;
    this.hp = this.maxHp;
    this.alive = true;
    this.radius = TARGET_HIT_RADIUS;

    this.position = new THREE.Vector3();
    this.velocity = new THREE.Vector3();
    this.age = Math.random() * 10;
    this.hitFlash = 0;

    const accent = new THREE.Color(accentHex);

    this.group = new THREE.Group();
    this.group.name = 'Target';

    // 核心：不透明的多面體，會投影也會被 depth prepass 記錄（軟粒子才會正確地被它擋住）
    this.coreMaterial = new THREE.MeshStandardMaterial({
      color: 0x1d2a38,
      emissive: accent.clone().multiplyScalar(0.55),
      metalness: 0.72,
      roughness: 0.26,
      flatShading: true
    });
    this.core = new THREE.Mesh(new THREE.IcosahedronGeometry(0.92, 1), this.coreMaterial);
    this.core.castShadow = true;
    this.core.receiveShadow = true;
    this.core.layers.set(LAYER.WORLD);
    this.group.add(this.core);

    // 外殼：線框，透明，掛 VFX 層（掛 WORLD 會污染 depth prepass）
    this.shellMaterial = new THREE.MeshBasicMaterial({
      color: accent, wireframe: true, transparent: true, opacity: 0.4, toneMapped: false, depthWrite: false
    });
    this.shell = new THREE.Mesh(new THREE.IcosahedronGeometry(1.38, 1), this.shellMaterial);
    this.shell.layers.set(LAYER.VFX);
    this.shell.renderOrder = 6;
    this.group.add(this.shell);

    // 腰環：平躺的細環，跟外殼反向轉
    this.ringMaterial = new THREE.MeshBasicMaterial({
      color: accent, transparent: true, opacity: 0.85, toneMapped: false, depthWrite: false
    });
    this.ring = new THREE.Mesh(new THREE.TorusGeometry(1.72, 0.045, 6, 48), this.ringMaterial);
    this.ring.rotation.x = -Math.PI / 2;
    this.ring.layers.set(LAYER.VFX);
    this.ring.renderOrder = 6;
    this.group.add(this.ring);

    // 地面投影環：讓玩家看得出靶在地上的位置（施法是打地面的）
    this.shadowRingMaterial = new THREE.MeshBasicMaterial({
      color: accent, transparent: true, opacity: 0.32, toneMapped: false, depthWrite: false
    });
    this.shadowRing = new THREE.Mesh(new THREE.RingGeometry(1.0, 1.22, 40), this.shadowRingMaterial);
    this.shadowRing.rotation.x = -Math.PI / 2;
    this.shadowRing.position.y = 0.02;
    this.shadowRing.layers.set(LAYER.VFX);
    this.shadowRing.renderOrder = 5;
  }

  /** 放到場上：位置、速度、與血量。 */
  place(x, z, speed) {
    this.position.set(x, TARGET_BASE_Y, z);
    const angle = Math.random() * Math.PI * 2;
    this.velocity.set(Math.cos(angle) * speed, 0, Math.sin(angle) * speed);
    this.group.position.copy(this.position);
    this.shadowRing.position.set(x, 0.02, z);
  }

  update(dt, speed) {
    this.age += dt;

    // 速度大小隨關卡改變，方向保留
    const len = Math.sqrt(this.velocity.x * this.velocity.x + this.velocity.z * this.velocity.z);
    if (len > 1e-4) {
      this.velocity.x = (this.velocity.x / len) * speed;
      this.velocity.z = (this.velocity.z / len) * speed;
    }

    this.position.x += this.velocity.x * dt;
    this.position.z += this.velocity.z * dt;

    // 碰到環的內外緣就沿半徑方向反彈（法線＝徑向）
    const dist = Math.sqrt(this.position.x * this.position.x + this.position.z * this.position.z);
    if (dist > 1e-4) {
      const nx = this.position.x / dist;
      const nz = this.position.z / dist;
      let bounced = false;
      if (dist > ARENA_OUTER) { bounced = true; }
      else if (dist < ARENA_INNER) { bounced = true; }
      if (bounced) {
        const dot = this.velocity.x * nx + this.velocity.z * nz;
        this.velocity.x -= 2 * dot * nx;
        this.velocity.z -= 2 * dot * nz;
        const target = dist > ARENA_OUTER ? ARENA_OUTER - 0.05 : ARENA_INNER + 0.05;
        this.position.x = nx * target;
        this.position.z = nz * target;
      }
    }

    // 上下浮動＋自轉；被打中時核心整個亮起來再衰減
    const bob = Math.sin(this.age * 1.9) * 0.22;
    this.group.position.set(this.position.x, this.position.y + bob, this.position.z);
    this.shadowRing.position.set(this.position.x, 0.02, this.position.z);

    this.core.rotation.y += dt * 0.6;
    this.core.rotation.x += dt * 0.25;
    this.shell.rotation.y -= dt * 0.9;
    this.ring.rotation.z += dt * 1.4;

    if (this.hitFlash > 0) {
      this.hitFlash = Math.max(0, this.hitFlash - dt * 3.2);
      const punch = 1 + this.hitFlash * 0.28;
      this.core.scale.setScalar(punch);
      this.coreMaterial.emissiveIntensity = 1 + this.hitFlash * 3.5;
      this.shellMaterial.opacity = 0.4 + this.hitFlash * 0.5;
    } else {
      this.core.scale.setScalar(1);
      this.coreMaterial.emissiveIntensity = 1;
      this.shellMaterial.opacity = 0.4;
    }
  }

  onHit() {
    this.hitFlash = 1;
  }

  get hpRatio() {
    return clamp(this.hp / this.maxHp, 0, 1);
  }

  dispose() {
    this.core.geometry.dispose();
    this.coreMaterial.dispose();
    this.shell.geometry.dispose();
    this.shellMaterial.dispose();
    this.ring.geometry.dispose();
    this.ringMaterial.dispose();
    this.shadowRing.geometry.dispose();
    this.shadowRingMaterial.dispose();
  }
}

/* ============================================================
   Game — 薄 App ＋ 玩法
============================================================ */
class Game {
  /**
   * @param {object} options
   *   canvas       畫布
   *   stage        畫布外框（量尺寸用，overlay 也貼在它上面）
   *   overlay      血條／傷害數字的容器（絕對定位、pointer-events:none）
   *   skillBar     技能按鈕容器（按鈕由本檔產生）
   *   notice       提示文字元素
   *   hud          { score, time, combo, maxCombo, kills, level } 各自的 DOM 元素
   *   onFinish     一局結束時的 callback：({ score, kills, combo })
   *   onStateChange 狀態變更 callback：('idle' | 'play' | 'over')
   */
  constructor(options) {
    this.opt = options;
    this.canvas = options.canvas;
    this.stage = options.stage;
    this.overlay = options.overlay;
    this.hudEls = options.hud;

    this.state = STATE_IDLE;
    this.elapsed = 0;
    this.timeLeft = ROUND_SECONDS;
    // 局時吃牆鐘（與 2D 版 2D 版 同一套 startAt / pausedTotal）：
    // 用累減 dt 會被 Time.tick() 的單幀上限（1/20 秒）截掉，10 FPS 時一局會
    // 拖成約 120 秒牆鐘時間，降級偵測也跟著延後。
    this._startAt = 0;       // 本局開始的時間戳（毫秒）
    this._pausedTotal = 0;   // 本局累計暫停時間（毫秒），倒數不算它
    this._pausedAt = 0;      // 目前這次暫停的起點（0＝沒在暫停）
    this.score = 0;
    this.kills = 0;
    this.combo = 0;
    this.maxCombo = 0;
    this.comboTimer = 0;
    this.level = 1;

    this.targets = [];
    this.casts = [];
    // 自管招式的實例池（AbilityManager 只認現役六招，封存四招＋光之鷹自管生成／update／回收）。
    // 一招一個池：實例不能跨招重用，但同一招連放會重複使用同一批物件。
    this._pathPools = {};
    for (let i = 0; i < PATH_ORDER.length; i++) { this._pathPools[PATH_ORDER[i]] = []; }
    this._pathActive = [];
    this._prewarmed = false;    // 首發預熱只做一次
    this._prewarmBlockMs = 0;   // 預熱「卡住主執行緒」多久（毫秒）——這個才是玩家有感的
    this._prewarmTotalMs = 0;   // 從開始到背景編譯完成的牆鐘時間（毫秒）
    this._prewarmDone = false;  // 背景編譯是否已完成
    this._prewarmHold = [];     // 等待編譯完成的實例：不進 _pathActive，不參與更新與預算
    this._pathReady = {};     // 每一招的著色器編譯完了沒（沒編完就先不讓放，見 _isPathReady）
    this._castSeq = 0;
    this._targetSeq = 0;
    this._damageTexts = [];

    this._raf = 0;
    this._running = false;
    this._disposed = false;
    this._contextLost = false;   // WebGL context 掉了就停擺，等玩家重新整理頁面
    this._lowMode = false;
    this._fpsFrames = 0;
    this._fpsTime = 0;
    this._lowStreak = 0;
    this._noticeTimer = 0;
    this._settleTimer = 0;
    this._resizeObserver = null;

    // 上游的施法原點是角色腳下；沒有角色，改成場中固定的法陣
    this.casterPosition = new THREE.Vector3(0, 0, 0);
    this.cooldowns = new Map();
    for (let i = 0; i < SKILL_ORDER.length; i++) { this.cooldowns.set(SKILL_ORDER[i], 0); }

    this._applySceneTuning();
    this._buildScene();
    this._setupEnvironment();
    this._buildCaster();
    this._bindEvents();
    this._buildSkillBar();

    this.selectSkill(ELEMENTS[0]);
    this._syncHud(true);

    // 最後才預熱：上面每一塊（renderer / post / 場景 / 法陣）都要先就位
    this._prewarmPath();
  }

  /* ---------------- 建置 ---------------- */

  /**
   * 場景調校：settings 是 vendored 檔案裡的活物件，這裡只在執行期改值，
   * 不動 settings.js 原始碼（六招全留，一個都沒裁）。
   */
  _applySceneTuning() {
    // 把封存的 fire／water／earth／wind 與自製的 eagle 區塊掛進 settings 活物件
    //（bundle 載入時已各跑過一次，這裡是明示相依）。
    // 沒有它：PathAbility.config 是 undefined、AimController.setElement('fire') 會被擋掉。
    installLegacySettings();
    installEagleSettings();

    // ---- 平衡調整（keith 2026-08-29 拍板，Fable 定值）----
    // 怒濤衝原本 speed 7.5，飛滿 16 公尺要 2.1 秒——在 60 秒的快節奏局裡
    // 「放了要等兩秒才知道中沒中」，手感偏鈍。提到 12.0 → 約 1.33 秒。
    // 刻意寫在這裡而不是改 legacySettings.js：那支會進 bundle，
    // 為兩個數字重打 1.24MB 的產物不划算，而且寫在這裡 review 看得到。
    settings.water.speed = 12.0;

    // 鏡頭拉遠一點，整個環形場地才進得了畫面
    settings.camera.distance = 20;
    settings.camera.minDistance = 10;
    settings.camera.maxDistance = 30;
    settings.camera.targetHeight = 1.6;
    settings.camera.fov = 50;
    settings.camera.autoFrame = 0.3;
    // 沙盒預設 bloom 幾乎關著（0.03），遊戲要的是發光感，往上調一點；
    // 但 0.3 會把雷擊與光束整團打白（實測），0.15 才看得出電弧與火花的結構
    settings.post.bloomStrength = 0.15;
    settings.post.bloomRadius = 0.7;
    settings.post.bloomThreshold = 0.85;
    // 粒子總量：預設 1.0，流暢模式再降
    settings.global.particleCount = 1.0;
  }

  _buildScene() {
    const measure = () => {
      const w = Math.max(2, this.stage.clientWidth);
      const h = Math.max(2, this.stage.clientHeight);
      return { width: w, height: h };
    };
    this._measure = measure;

    this.time = new Time();
    this.renderer = new GameRenderer(this.canvas, measure);

    const box = measure();
    this.rig = new CameraRig(this.canvas);
    this.camera = this.rig.camera;
    this.rig.resize(box.width, box.height);

    this.environment = new Environment(this.renderer, this.camera);
    this.scene = this.environment.scene;

    this.ground = new Ground(this.environment);   // 不呼叫 loadTextures → 走程序化石地分支
    this.dust = new DustMotes();
    this.scene.add(this.ground.mesh, this.dust.points);
    this.dust.setPixelRatio(this.renderer.gl.getPixelRatio());

    this.particles = new ParticleEngine(this.scene);
    this.lights = new LightPool(this.scene);
    this.decals = new DecalSystem(this.scene);
    this.fissures = new FissureSystem(this.scene);
    this.bursts = new BurstSystem(this.scene);
    this.shake = new CameraShake(this.rig);
    this.flash = new ScreenFlash();

    // 自管那五招吃同一份 context（火／水／風／鷹多用到 camera，土多用到 environment，其餘一樣）
    this._abilityContext = {
      scene: this.scene,
      camera: this.camera,
      environment: this.environment,
      particles: this.particles,
      lights: this.lights,
      decals: this.decals,
      fissures: this.fissures,
      bursts: this.bursts,
      shake: this.shake,
      flash: this.flash
    };
    this.abilities = new AbilityManager(this._abilityContext);

    this.input = new GameInput(this.canvas);
    this.aim = new AimController(this.camera);
    this.scene.add(this.aim.object3D);

    this.post = new PostProcessing(this.renderer, this.scene, this.camera);
  }

  /**
   * 環境光。上游是載一張 HDRI 進 Environment.loadEnvironment()，這裡不載外部檔，
   * 但那條路徑同時做了兩件事，拿掉之後兩個破口都要自己補：
   *
   *   ① scene.environment（IBL）沒了 → 全場 MeshStandardMaterial 變暗變平。
   *      → 用 RoomEnvironment ＋ PMREMGenerator 產程序化環境光補上。
   *   ② frame.uEnvMap 沒了 → GlacierMaterial 直接 texture2D(uEnvMap, …) 取反射，
   *      沒東西可取＝冰的反射全黑。
   *      → 餵一張小張的 CanvasTexture 漸層（等距長方投影：v=1 是天頂、v=0 是地面）。
   */
  _setupEnvironment() {
    const pmrem = new THREE.PMREMGenerator(this.renderer.gl);
    pmrem.compileEquirectangularShader();
    const room = new RoomEnvironment();
    this._envTarget = pmrem.fromScene(room, 0.04);
    this.scene.environment = this._envTarget.texture;
    this.scene.environmentIntensity = settings.environment.envIntensity;
    room.traverse((node) => {
      if (node.geometry) { node.geometry.dispose(); }
      if (node.material) { node.material.dispose(); }
    });
    pmrem.dispose();

    this._fakeEnvMap = this._createFakeEnvMap();
    frame.uEnvMap.value = this._fakeEnvMap;
  }

  /** 冰面反射用的替代環境貼圖：64×32 的上下漸層，帶一顆柔和的高光。 */
  _createFakeEnvMap() {
    const canvas = document.createElement('canvas');
    canvas.width = 64;
    canvas.height = 32;
    const ctx = canvas.getContext('2d');

    const grad = ctx.createLinearGradient(0, 0, 0, 32);
    grad.addColorStop(0.0, '#b9d8ff');   // 天頂：冷白
    grad.addColorStop(0.45, '#5f7796');  // 水平線
    grad.addColorStop(0.6, '#2b3644');
    grad.addColorStop(1.0, '#12171f');   // 地面：接近背景色
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 64, 32);

    // 一顆假的關鍵光，讓冰面上有東西可以反射
    const spot = ctx.createRadialGradient(16, 7, 0, 16, 7, 13);
    spot.addColorStop(0, 'rgba(255,255,255,0.95)');
    spot.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = spot;
    ctx.fillRect(0, 0, 64, 32);

    const texture = new THREE.CanvasTexture(canvas);
    texture.mapping = THREE.EquirectangularReflectionMapping;
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.wrapS = THREE.RepeatWrapping;
    texture.wrapT = THREE.ClampToEdgeWrapping;
    texture.minFilter = THREE.LinearFilter;
    texture.magFilter = THREE.LinearFilter;
    texture.generateMipmaps = false;
    texture.needsUpdate = true;
    return texture;
  }

  /** 施法法陣：沒有角色，但玩家要看得出技能從哪裡出去。 */
  _buildCaster() {
    this.casterGroup = new THREE.Group();

    const ringMat = new THREE.MeshBasicMaterial({
      color: 0x7fd8ff, transparent: true, opacity: 0.55, toneMapped: false, depthWrite: false
    });
    const ring = new THREE.Mesh(new THREE.RingGeometry(1.05, 1.3, 64), ringMat);
    ring.rotation.x = -Math.PI / 2;
    ring.position.y = 0.02;
    ring.layers.set(LAYER.VFX);
    ring.renderOrder = 4;

    const innerMat = new THREE.MeshBasicMaterial({
      color: 0x9ee8ff, transparent: true, opacity: 0.22, toneMapped: false, depthWrite: false
    });
    const inner = new THREE.Mesh(new THREE.RingGeometry(0.2, 0.85, 48), innerMat);
    inner.rotation.x = -Math.PI / 2;
    inner.position.y = 0.02;
    inner.layers.set(LAYER.VFX);
    inner.renderOrder = 4;

    const crystalMat = new THREE.MeshStandardMaterial({
      color: 0x203040, emissive: new THREE.Color(0x4fb8ff), emissiveIntensity: 1.4,
      metalness: 0.6, roughness: 0.2, flatShading: true
    });
    const crystal = new THREE.Mesh(new THREE.OctahedronGeometry(0.42, 0), crystalMat);
    crystal.position.y = 1.05;
    crystal.castShadow = true;
    crystal.layers.set(LAYER.WORLD);

    this.casterGroup.add(ring, inner, crystal);
    this.casterGroup.position.copy(this.casterPosition);
    this.scene.add(this.casterGroup);

    this._casterCrystal = crystal;
    this._casterParts = [
      { mesh: ring, material: ringMat },
      { mesh: inner, material: innerMat },
      { mesh: crystal, material: crystalMat }
    ];
  }

  _bindEvents() {
    this.renderer.onResize((width, height, pixelRatio) => {
      this.rig.resize(width, height);
      this.post.setSize(width, height, pixelRatio);
      this.dust.setPixelRatio(pixelRatio);
      if (!this._running) { this._renderOnce(); }
    });

    this.input.on('pointer:move', (pointer) => this.aim.point(pointer));
    this.input.on('pointer:confirm', (pointer) => {
      this.aim.point(pointer);
      // 觸控只會有一次 pointerdown，沒有先來的 pointermove；
      // 不先跑一次 _resolve()，第一次點擊會沿用上一幀的舊方向。
      this.aim.update(0);
      this.aim.confirm();
    });
    this.input.on('action', (action, slot) => {
      if (action !== 'ability') { return; }
      const element = SKILL_ORDER[slot];
      if (element) { this.selectSkill(element); }
    });

    this.aim.on('cast', (origin, direction, distance) => this._onCast(origin, direction, distance));
    this.aim.on('reject', () => this.showNotice('太近了，往外瞄一點'));

    // 版面內的畫布會因為排行榜載入／欄位換行而改變寬高，光聽 window.resize 會漏掉
    if (typeof window.ResizeObserver === 'function') {
      this._resizeObserver = new window.ResizeObserver(() => { this.renderer.handleResize(); });
      this._resizeObserver.observe(this.stage);
    }

    this._onVisibility = () => {
      if (document.hidden) {
        this._pauseClock();
        this._stopLoop();
      } else if (this.state === STATE_PLAY) {
        this._resumeClock();
        this.time.reset();
        this._startLoop();
      } else {
        this._renderOnce();
      }
    };
    document.addEventListener('visibilitychange', this._onVisibility, false);

    // WebGL context 遺失（行動版 Chrome 切背景、記憶體壓力、驅動程式重置）。
    // 不處理的話畫面全黑但 rAF 續跑、倒數續走，60 秒後照樣送出一筆成績。
    // preventDefault() 是讓瀏覽器願意嘗試還原 context 的前提。
    this._onContextLost = (e) => {
      e.preventDefault();
      this._contextLost = true;
      this._pauseClock();
      this._stopLoop();
      this.showNotice('顯示資源被系統回收，請重新整理頁面');
      this._noticeTimer = 0;   // 迴圈已經停了，提示就一直留在畫面上
    };
    // 不做完整重建（材質與著色器都得重新上傳）：只把提示換成可以重來的說法。
    this._onContextRestored = () => {
      this.showNotice('顯示資源已恢復，重新整理頁面後即可重新開始');
      this._noticeTimer = 0;
    };
    this.canvas.addEventListener('webglcontextlost', this._onContextLost, false);
    this.canvas.addEventListener('webglcontextrestored', this._onContextRestored, false);
  }

  _buildSkillBar() {
    const bar = this.opt.skillBar;
    if (!bar) { return; }
    this._skillButtons = {};
    let html = '';
    for (let i = 0; i < SKILL_ORDER.length; i++) {
      const element = SKILL_ORDER[i];
      const spec = SKILLS[element];
      html += '<button type="button" class="skill-btn" data-element="' + escapeHtml(element) + '" ' +
        'style="--accent:' + escapeHtml(spec.accent) +
        ';--accent-text:' + escapeHtml(readableAccent(spec.accent)) + '">' +
        '<span class="skill-key">' + escapeHtml(spec.key) + '</span>' +
        '<span class="skill-name">' + escapeHtml(spec.name) + '</span>' +
        '<span class="skill-cd"></span></button>';
    }
    bar.innerHTML = html;
    const nodes = bar.querySelectorAll('.skill-btn');
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i];
      const element = node.getAttribute('data-element');
      this._skillButtons[element] = { root: node, cd: node.querySelector('.skill-cd'), lastRatio: -1 };
      node.addEventListener('click', () => this.selectSkill(element), false);
    }
  }

  /* ---------------- 對外 ---------------- */

  selectSkill(element) {
    if (!SKILLS[element]) { return; }
    this.current = element;
    this.abilities.select(element);
    this.aim.setElement(element);
    if (this._skillButtons) {
      for (const key in this._skillButtons) {
        if (!Object.prototype.hasOwnProperty.call(this._skillButtons, key)) { continue; }
        const btn = this._skillButtons[key];
        if (key === element) { btn.root.classList.add('active'); }
        else { btn.root.classList.remove('active'); }
      }
    }
  }

  start() {
    if (this._disposed) { return; }
    if (this._settleTimer) { window.clearTimeout(this._settleTimer); this._settleTimer = 0; }
    this.state = STATE_PLAY;
    this.elapsed = 0;
    this.timeLeft = ROUND_SECONDS;
    this._startAt = nowMs();
    this._pausedTotal = 0;
    this._pausedAt = 0;
    this.score = 0;
    this.kills = 0;
    this.combo = 0;
    this.maxCombo = 0;
    this.comboTimer = 0;
    this.level = 1;

    this._clearTargets();
    this._clearCasts();
    this.abilities.clear();
    this._clearPath();
    this.particles.reset();
    this.decals.clear();
    this.fissures.clear();
    this.bursts.clear();
    this.lights.reset();
    this.shake.reset();
    this.flash.reset();
    for (let i = 0; i < SKILL_ORDER.length; i++) { this.cooldowns.set(SKILL_ORDER[i], 0); }

    this._spawnTargets();
    this._syncHud(true);
    this._emitState();
    this.time.reset();
    this._startLoop();
  }

  showNotice(text) {
    const el = this.opt.notice;
    if (!el) { return; }
    el.textContent = text;
    el.classList.add('show');
    this._noticeTimer = 2.2;
  }

  dispose() {
    if (this._disposed) { return; }
    this._disposed = true;
    this._stopLoop();
    if (this._settleTimer) { window.clearTimeout(this._settleTimer); this._settleTimer = 0; }
    if (this._resizeObserver) { this._resizeObserver.disconnect(); this._resizeObserver = null; }
    document.removeEventListener('visibilitychange', this._onVisibility, false);
    this.canvas.removeEventListener('webglcontextlost', this._onContextLost, false);
    this.canvas.removeEventListener('webglcontextrestored', this._onContextRestored, false);
    this._clearTargets();
    this._clearDamageTexts();
    this.input.dispose();
    this.aim.dispose();
    this._clearPath();
    // 背景編譯還沒回來就關頁面：預熱實例要一起釋放
    for (let i = 0; i < this._prewarmHold.length; i++) { this._prewarmHold[i].dispose(); }
    this._prewarmHold.length = 0;
    for (let k = 0; k < PATH_ORDER.length; k++) {
      const pool = this._pathPools[PATH_ORDER[k]];
      for (let i = 0; i < pool.length; i++) { pool[i].dispose(); }
      pool.length = 0;
    }
    this.abilities.dispose();
    this.particles.dispose();
    this.decals.dispose();
    this.fissures.dispose();
    this.bursts.dispose();
    this.lights.dispose();
    this.ground.dispose();
    this.dust.dispose();
    this.post.dispose();
    for (let i = 0; i < this._casterParts.length; i++) {
      this._casterParts[i].mesh.geometry.dispose();
      this._casterParts[i].material.dispose();
    }
    if (this._envTarget) { this._envTarget.dispose(); this._envTarget = null; }
    if (this._fakeEnvMap) { this._fakeEnvMap.dispose(); this._fakeEnvMap = null; }
    frame.uEnvMap.value = null;
    this.environment.dispose();
    this.rig.dispose();
    this.renderer.dispose();
  }

  /* ---------------- 迴圈 ---------------- */

  /** 暫停倒數（切走分頁／context 遺失）。特效動畫用的 raw dt 不受影響。 */
  _pauseClock() { if (this._pausedAt === 0) { this._pausedAt = nowMs(); } }

  /** 回到前景：把這次暫停的長度補進 pausedTotal，倒數不會被偷走秒數。 */
  _resumeClock() {
    if (this._pausedAt === 0) { return; }
    this._pausedTotal = this._pausedTotal + (nowMs() - this._pausedAt);
    this._pausedAt = 0;
  }

  _startLoop() {
    if (this._running || this._disposed || this._contextLost) { return; }
    this._running = true;
    const loop = () => {
      if (!this._running) { return; }
      this._raf = window.requestAnimationFrame(loop);
      this._frame();
    };
    this._raf = window.requestAnimationFrame(loop);
  }

  /** 待機（idle / over）與切走分頁時停 rAF，不燒 GPU。 */
  _stopLoop() {
    this._running = false;
    if (this._raf) { window.cancelAnimationFrame(this._raf); this._raf = 0; }
  }

  /** 待機時只畫一張靜態的舞台（不啟動 rAF）。 */
  _renderOnce() {
    if (this._disposed || this._contextLost) { return; }
    const gl = this.renderer.gl;
    gl.info.reset();
    frame.uTime.value = this.elapsed;
    frame.uDelta.value = 0;
    frame.uShaderIntensity.value = settings.global.shaderIntensity;
    frame.uGlobalGlow.value = settings.global.glow;
    frame.uCameraNear.value = this.camera.near;
    frame.uCameraFar.value = this.camera.far;
    this.renderer.syncSettings();
    this.environment.setFocus(this.casterPosition.x, this.casterPosition.z);
    this.environment.update();
    this.ground.update(this.elapsed);
    this.dust.update(this.elapsed, this.casterPosition);
    this.rig.setAnchor(this.casterPosition.x, 0, this.casterPosition.z);
    this.rig.update(1 / 60);
    gl.shadowMap.needsUpdate = true;
    this.post.sync(this.elapsed, this.flash);
    this.post.render();
  }

  _frame() {
    const gl = this.renderer.gl;
    gl.info.reset();

    const raw = this.time.tick();
    const dt = raw * settings.global.timeScale;
    this.elapsed += dt;

    /* ---- 共用 uniform ---- */
    frame.uTime.value = this.elapsed;
    frame.uDelta.value = dt;
    frame.uShaderIntensity.value = settings.global.shaderIntensity;
    frame.uGlobalGlow.value = settings.global.glow;
    frame.uCameraNear.value = this.camera.near;
    frame.uCameraFar.value = this.camera.far;

    /* ---- 場景 ---- */
    this.renderer.syncSettings();
    this.environment.setFocus(this.casterPosition.x, this.casterPosition.z);
    this.environment.update();

    /* ---- 瞄準（吃真實時間，指示器不受 timeScale 影響） ---- */
    this.aim.setOrigin(this.casterPosition);
    this.aim.update(raw);

    /* ---- 冷卻與備戰：冷卻中收起指示器，好了再自動舉起 ---- */
    this._updateCooldowns(raw);

    this.ground.update(this.elapsed);
    this.dust.update(this.elapsed, this.casterPosition);

    /* ---- 技能與命中 ---- */
    this.abilities.update(dt);
    this._updatePath(dt);
    this._updateTargets(dt);
    this._resolveHits(dt);

    this.particles.flush();
    this.decals.update(dt);
    this._capDecals();
    this.fissures.update(dt);
    this.bursts.update(dt);
    this.lights.update(dt);

    /* ---- 局面計時 ---- */
    if (this.state === STATE_PLAY) {
      if (this.comboTimer > 0) {
        this.comboTimer -= raw;
        if (this.comboTimer <= 0) { this.combo = 0; }
      }
      // 只有「這一局還剩幾秒」吃牆鐘（扣掉暫停區間）；combo 視窗、冷卻、
      // 特效動畫維持用 raw，掉幀時動畫慢下來是正常的，倒數不能跟著慢。
      this.timeLeft = ROUND_SECONDS - (nowMs() - this._startAt - this._pausedTotal) / 1000;
      if (this.timeLeft <= 0) { this.timeLeft = 0; this._finish(); }
    }

    /* ---- 鏡頭 ---- */
    // 自管那五招不在 AbilityManager 裡，focus 抓不到；沒有現役技能在飛就換追它們
    let focus = this.abilities.focus;
    if (!focus) {
      for (let i = this._pathActive.length - 1; i >= 0; i--) {
        if (this._pathActive[i].isActive) { focus = this._pathActive[i]; break; }
      }
    }
    if (focus) {
      let focusWeight = clamp(1 - focus.u * 0.4, 0, 1);
      // 收尾會長出大型物件的招要降低追焦權重（目前只有颶風捲）：龍捲有 8 公尺高，
      // 鏡頭貼著落點的話整支糊在畫面上，玩家看不到自己打中沒有。
      const focusSpec = SKILLS[focus.element];
      if (focusSpec && focusSpec.finaleFocus !== undefined && focus.phase !== AbilityPhase.TRAVEL) {
        focusWeight = focusWeight * focusSpec.finaleFocus;
      }
      this.rig.lookAt(focus.position, focusWeight);
    }
    this.rig.setAnchor(this.casterPosition.x, 0, this.casterPosition.z);
    this.shake.update(raw);
    this.flash.update(raw);
    this.rig.update(raw);

    // 法陣的水晶跟著轉，讓待機畫面也有生氣
    this._casterCrystal.rotation.y += raw * 0.8;
    this._casterCrystal.position.y = 1.05 + Math.sin(this.elapsed * 1.6) * 0.06;

    /* ---- 繪製 ---- */
    gl.shadowMap.needsUpdate = true;
    this.post.sync(this.elapsed, this.flash);
    this.post.render();

    /* ---- HUD / overlay ---- */
    this._updateOverlay(raw);
    this._syncHud(false);
    this._watchPerformance(raw);
  }

  /**
   * 地面痕跡超過上限就把最舊的收回池子。
   * 退場步驟與上游 DecalSystem.clear() 相同（active 移除 ＋ 放回它自己的池），
   * 只是改成「最舊的先走」而不是全部清掉——全部清掉會讓整片地面痕跡同時消失，很突兀。
   * active 是依 spawn 順序 push 的，所以 index 0 一定是最舊、也最淡的那一片。
   */
  _capDecals() {
    const budget = this._lowMode ? DECAL_BUDGET_LOW : DECAL_BUDGET;
    let over = this.decals.active.length - budget;
    while (over > 0) {
      const oldest = this.decals.active.shift();
      if (!oldest) { break; }
      this.decals._poolFor(oldest.type).release(oldest);
      over = over - 1;
    }
  }

  /* ---------------- 冷卻與施法 ---------------- */

  _updateCooldowns(raw) {
    let currentReady = false;
    for (let i = 0; i < SKILL_ORDER.length; i++) {
      const element = SKILL_ORDER[i];
      const remaining = this.cooldowns.get(element);
      const next = remaining > 0 ? Math.max(0, remaining - raw) : 0;
      if (next !== remaining) { this.cooldowns.set(element, next); }
      if (element === this.current) { currentReady = next <= 0; }

      if (this._skillButtons && this._skillButtons[element]) {
        const btn = this._skillButtons[element];
        const total = SKILLS[element].cooldown;
        // 還在背景編譯的自管招：遮罩填滿，玩家看得出現在還不能用
        const notReady = isPathSkill(element) && !this._isPathReady(element);
        const ratio = notReady ? 1 : (total > 0 ? clamp(next / total, 0, 1) : 0);
        // 只在明顯變化時才寫 DOM，避免每幀 6 次 style 重排
        if (Math.abs(ratio - btn.lastRatio) > 0.02 || (ratio === 0 && btn.lastRatio !== 0)) {
          btn.lastRatio = ratio;
          btn.cd.style.height = (ratio * 100).toFixed(0) + '%';
        }
      }
    }

    // 局中且冷卻好了就自動舉起指示器；冷卻中收起來（玩家看得出還不能放）
    if (this.state === STATE_PLAY && currentReady) {
      if (!this.aim.isArmed) { this.aim.arm(); }
    } else if (this.aim.isArmed) {
      this.aim.cancel();
    }
  }

  _onCast(origin, direction, distance) {
    if (this.state !== STATE_PLAY) { return; }
    const element = this.current;
    const spec = SKILLS[element];
    if (!spec) { return; }
    if (this.cooldowns.get(element) > 0) { return; }

    // 封存四招與光之鷹走自管池，不進 AbilityManager
    if (isPathSkill(element)) {
      // 著色器還在背景編譯：擋下來並告知玩家。硬放的話那一幀會等編譯完成
      //（本機實測最壞 14.6 秒），畫面像當掉。
      if (!this._isPathReady(element)) { this.showNotice(spec.name + ' 準備中，請稍候'); return; }
      this._castPath(element, origin, direction, distance, spec);
      return;
    }

    // 同時最多 MAX_ACTIVE_ABILITIES 個現役實例（上游是 4，這裡自己收更緊）。
    // 退場步驟照抄 AbilityManager.cast 的寫法：destroy() 之後放回它自己的池。
    while (this.abilities.active.length >= MAX_ACTIVE_ABILITIES) {
      this._retireOldestNative();
    }
    // 再壓一道兩邊合計的上限
    this._enforceTotalBudget();

    const ability = this.abilities.cast(origin, direction, distance, element);
    if (!ability) { return; }

    this.cooldowns.set(element, spec.cooldown);

    // 技能實例是共用池，同一個物件會被下一發重複使用；
    // 給每一發一個流水號，命中追蹤才不會認錯人。
    this._castSeq = this._castSeq + 1;
    ability.__castId = this._castSeq;
    this.casts.push({
      ability: ability,
      castId: this._castSeq,
      element: element,
      hit: {},                         // 這一發已經打到過哪些靶（每發每靶只計 1 次）
      tickAcc: spec.tick > 0 ? spec.tick : 0,   // 光束：第一幀就先結算一次
      prevX: origin.x,
      prevZ: origin.z
    });
  }

  /* ---------------- 自管技能池（PathAbility 一族的生命週期） ----------------
     上游把火水土風退役時連基底一起換掉了：封存那四招都繼承 PathAbility，
     吃 spawn(curve)＋弧長走訪；現役 AbilityManager 只會 spawn(origin, direction,
     distance)，硬塞要改 vendored 檔案。所以這四招在這一層自己生成、update、回收，
     其餘（冷卻、命中、計分、UI）完全走既有那一套。

     自製的光之鷹（src/custom/EagleAbility.js）同樣繼承 PathAbility，
     所以直接掛進同一個池，一行機制都沒有另外寫——包含就緒閘門與同時施法預算。 */

  /** 取一個可用的實例。第一次用到才建構（跟上游 ObjectPool 一樣是延遲建立）。 */
  _acquirePath(element) {
    const pool = this._pathPools[element];
    const pooled = pool.pop();
    if (pooled) { return pooled; }
    const Type = PATH_TYPES[element];
    const ability = new Type(this._abilityContext);
    this.scene.add(ability.group);
    ability.group.visible = false;
    ability.__arc = new ArcPath();   // 每個實例自己一條可重複使用的曲線
    return ability;
  }

  /** 收掉最舊的現役實例（退場步驟照抄 AbilityManager.cast）。 */
  _retireOldestNative() {
    const oldest = this.abilities.active.shift();
    if (!oldest) { return false; }
    oldest.destroy();
    this.abilities.pools.get(oldest.element).release(oldest);
    this._dropCast(oldest);
    return true;
  }

  /** 收掉最舊的自管實例。 */
  _retireOldestPath() {
    const oldest = this._pathActive.shift();
    if (!oldest) { return false; }
    oldest.destroy();
    this._pathPools[oldest.element].push(oldest);
    this._dropCast(oldest);
    return true;
  }

  /**
   * 兩邊合計不得超過 MAX_ACTIVE_TOTAL。
   * 超過就退最舊的那一發——用 __castId 比，不分陣營，先放的先走，
   * 這樣「連按兩招再補第三招」不會憑陣營決定誰被犧牲。
   */
  _enforceTotalBudget() {
    let guard = 8;   // 防呆：任何情況都不要變成無窮迴圈
    while (this.abilities.active.length + this._pathActive.length >= MAX_ACTIVE_TOTAL && guard > 0) {
      guard = guard - 1;
      const native = this.abilities.active[0];
      const legacy = this._pathActive[0];
      if (!native && !legacy) { break; }
      let retired;
      if (!native) { retired = this._retireOldestPath(); }
      else if (!legacy) { retired = this._retireOldestNative(); }
      else if (native.__castId <= legacy.__castId) { retired = this._retireOldestNative(); }
      else { retired = this._retireOldestPath(); }
      if (!retired) { break; }
    }
  }

  _castPath(element, origin, direction, distance, spec) {
    // 自管陣營自己的上限，超過就把最舊的收掉
    let guard = 8;
    while (this._pathActive.length >= MAX_ACTIVE_PATH && guard > 0) {
      guard = guard - 1;
      if (!this._retireOldestPath()) { break; }
    }
    // 再壓一道兩邊合計的上限
    this._enforceTotalBudget();

    const ability = this._acquirePath(element);
    // 現役給的是「起點＋方向＋距離」，PathAbility 基底要的是曲線 → 這裡合成一條微拋物線
    ability.spawn(ability.__arc.set(origin, direction, distance));
    this._pathActive.push(ability);

    this.cooldowns.set(element, spec.cooldown);

    this._castSeq = this._castSeq + 1;
    ability.__castId = this._castSeq;
    this.casts.push({
      ability: ability,
      castId: this._castSeq,
      element: element,
      hit: {},
      tickAcc: 0,
      prevX: ability.position.x,
      prevY: ability.position.y,
      prevZ: ability.position.z
    });
  }

  /** 每幀推進，跑完的收回池子（步驟與 AbilityManager.update 相同）。 */
  _updatePath(dt) {
    for (let i = this._pathActive.length - 1; i >= 0; i--) {
      const ability = this._pathActive[i];
      ability.update(dt);
      if (ability.isFinished) {
        this._pathActive.splice(i, 1);
        ability.destroy();
        this._pathPools[ability.element].push(ability);
      }
    }
  }

  /**
   * 首發預熱：載入階段把封存那四招的著色器先編譯掉，玩家第一次施放才不會凍住。
   *
   * 為什麼非做不可：這四招的材質是全頁最重的著色器，第一次送出 draw call 時才編譯，
   * 那一幀整個凍住。本機（Intel UHD 730／ANGLE D3D11）實測冷編譯：
   * 水 9.3 秒、火 1.8 秒、土 1.1 秒、風 0.5 秒。水特別誇張是因為它的光線行進主迴圈
   * 是 64 次外層 × 4 次內層、HLSL 會完全展開——那是 vendored 的封存材質，不能改。
   *
   * 所以不能用「地底偷放一發、當場畫兩幀」那種同步作法（火單獨一招時可行，
   * 四招加起來會把載入卡住 12.7 秒，頁面直接像當掉）。改成兩段：
   *
   *   ① 同步段（只有幾十毫秒）：四招各建一個實例、擺到地板下方 400 公尺、
   *      開 visible，讓 renderer.compileAsync() 的場景遍歷掃得到它們的材質，
   *      呼叫完**立刻**關掉 visible——遍歷是同步做完的，關掉之後這些網格
   *      不會被任何一幀畫到，待機畫面就不會卡在「等 program 連結完成」。
   *   ② 背景段：GPU 驅動程式用 KHR_parallel_shader_compile 在別的執行緒編譯，
   *      主執行緒照樣跑（頁面可以互動、可以按開始）。編完之後再把實例開回來、
   *      補畫兩幀（此時 program 已就緒，這兩幀很快），確保「真的送過 draw call」，
   *      然後收乾淨。
   *
   * 玩家為什麼看不到（跟火那一輪同一套，實測預熱幀與基準幀逐位元組相同）：
   *   ① 位置在地板下方 400 公尺，正常鏡頭永遠拍不到
   *   ② 只跑 TRAVEL 兩幀就 destroy()，永遠進不到 IMPACT → 沒有爆炸、地面痕跡、
   *      鏡頭震動、螢幕閃光（土的石塔、風的龍捲也都在 IMPACT 才出現）
   *   ③ 不放進 _pathActive、沒有 cast 紀錄 → 不會被 _updatePath 推進、
   *      不佔同時施法預算、_resolveHits 也看不到 → 不計分、不撞靶
   *   ④ 收尾 reset 粒子與燈池，碎屑與動態光一個都不留
   *
   * 失敗一律吞掉：預熱只是效能優化，不能擋住遊戲啟動（頁面的 createGame 外面
   * 就有 try/catch，例外跑出去會讓整頁退到「無法在此裝置遊玩」）。
   */
  _prewarmPath() {
    if (this._prewarmed) { return this._prewarmBlockMs; }
    this._prewarmed = true;
    const started = nowMs();

    try {
      for (let k = 0; k < PATH_ORDER.length; k++) {
        const element = PATH_ORDER[k];
        try {
          const ability = this._acquirePath(element);
          _v3.set(0, PREWARM_DEPTH, 0);
          _v3b.set(1, 0, 0);
          ability.spawn(ability.__arc.set(_v3, _v3b, PREWARM_SPAN));
          // 撐出幾何（緞帶、instanced 矩陣），材質才有實體可以編譯。
          // 注意不推進到 IMPACT，只跑一次 TRAVEL。
          ability.update(1 / 60);
          this._prewarmHold.push(ability);
        } catch (err) {
          // 一招失敗不影響其餘三招
          if (window.console && window.console.warn) {
            window.console.warn('技能預熱略過（不影響遊玩）：' + element, err);
          }
        }
      }

      const gl = this.renderer.gl;
      if (this._prewarmHold.length > 0 && typeof gl.compileAsync === 'function') {
        // 四招一起送編譯。曾經試過「一招一招編、編好一招開放一招」，
        // 但序列化之後總時間從 18.7 秒暴增到 60.3 秒（一局才 60 秒，等於整局都在等），
        // 所以改回整批：全部編完才一起開放，期間玩家點到就用就緒閘門擋下來。
        this._setPrewarmVisible(true);
        const pending = gl.compileAsync(this.scene, this.camera);
        // 遍歷是同步做完的 → 立刻收起來，接下來每一幀都不會畫到它們
        this._setPrewarmVisible(false);
        const settle = () => { this._finishPrewarm(started); };
        pending.then(settle, settle);
      } else {
        // 沒有 compileAsync（舊瀏覽器）就退回同步：慢，但至少只慢一次，
        // 而且不擋玩家（_isPathReady 在沒有閘門資料時一律放行）
        this._finishPrewarm(started);
      }
    } catch (err2) {
      if (window.console && window.console.warn) {
        window.console.warn('技能預熱略過（不影響遊玩）：', err2);
      }
      this._finishPrewarm(started);
    }

    this._prewarmBlockMs = nowMs() - started;
    return this._prewarmBlockMs;
  }

  /**
   * 這一招可以放了嗎？
   * 只有「有在跑預熱、而且這一招還沒編完」才擋；沒有預熱機制（舊瀏覽器、
   * 預熱整段失敗）時一律放行——寧可讓它卡一下，也不要讓技能永遠放不出來。
   */
  _isPathReady(element) {
    if (!this._prewarmed) { return true; }
    if (this._prewarmDone) { return true; }
    if (this._prewarmHold.length === 0) { return true; }
    return this._pathReady[element] === true;
  }

  /** 預熱實例的顯示開關（只有它們，不動場上正在飛的技能）。 */
  _setPrewarmVisible(visible) {
    for (let i = 0; i < this._prewarmHold.length; i++) {
      this._prewarmHold[i].group.visible = visible;
    }
  }

  /** 背景編譯完成：補畫兩幀（確保真的送過 draw call），然後把預熱實例收乾淨。 */
  _finishPrewarm(started) {
    if (this._prewarmDone) { return; }
    this._prewarmDone = true;
    try {
      if (this._prewarmHold.length > 0 && !this._disposed && !this._contextLost) {
        this._setPrewarmVisible(true);
        for (let f = 0; f < PREWARM_FRAMES; f++) {
          for (let i = 0; i < this._prewarmHold.length; i++) { this._prewarmHold[i].update(1 / 60); }
          this._renderOnce();
        }
      }
    } catch (err) {
      if (window.console && window.console.warn) {
        window.console.warn('技能預熱收尾略過：', err);
      }
    }
    try {
      for (let i = 0; i < this._prewarmHold.length; i++) {
        const ability = this._prewarmHold[i];
        ability.destroy();                       // 這一步就會把 group.visible 關掉
        this._pathPools[ability.element].push(ability);
      }
      this._prewarmHold.length = 0;
      this.particles.reset();
      this.lights.reset();
    } catch (err2) {
      if (window.console && window.console.warn) {
        window.console.warn('技能預熱收尾略過（粒子）：', err2);
      }
    }
    for (let k = 0; k < PATH_ORDER.length; k++) { this._pathReady[PATH_ORDER[k]] = true; }
    this._prewarmTotalMs = nowMs() - started;
  }

  /** 開新局／結束時把在飛的自管技能全部收掉（比照 AbilityManager.clear）。 */
  _clearPath() {
    for (let i = 0; i < this._pathActive.length; i++) {
      const ability = this._pathActive[i];
      ability.destroy();
      this._pathPools[ability.element].push(ability);
    }
    this._pathActive.length = 0;
  }

  _dropCast(ability) {
    for (let i = this.casts.length - 1; i >= 0; i--) {
      if (this.casts[i].ability === ability) { this.casts.splice(i, 1); }
    }
  }

  _clearCasts() {
    this.casts.length = 0;
  }

  /* ---------------- 命中判定（上游沒有，整段自寫） ---------------- */

  _resolveHits(dt) {
    // 這一幀被打爆的靶先蒐集起來，全部 cast 結算完才移除與補靶（見下面迴圈的註解）
    const killed = [];

    for (let i = this.casts.length - 1; i >= 0; i--) {
      const cast = this.casts[i];
      const ability = cast.ability;

      // 已經被回收（或被下一發重複使用）就不再追蹤
      if (ability.__castId !== cast.castId || !ability.isActive) {
        this.casts.splice(i, 1);
        continue;
      }

      const spec = SKILLS[cast.element];
      let evaluate = true;

      const phase = ability.phase;

      // 颶風捲的收尾是龍捲風：它會在落點站著轉 1.6 秒，這段期間改用範圍判定，
      // 並比照光束每 tick 秒重開一次計數（否則龍捲把靶捲在裡面卻只算 1 下）。
      const inVortex = (spec.vortex !== undefined && phase === AbilityPhase.IMPACT);

      // 光束是持續型：每 0.25 秒結算一次，每次結算重新開放「每靶 1 次」
      const tick = inVortex ? spec.vortex.tick : spec.tick;
      if (tick > 0) {
        cast.tickAcc += dt;
        if (cast.tickAcc >= tick) {
          cast.tickAcc -= tick;
          cast.hit = {};
        } else {
          evaluate = false;
        }
      }
      const inWindow = spec.shape === 'zone'
        ? (phase === AbilityPhase.IMPACT)
        : (phase === AbilityPhase.TRAVEL || phase === AbilityPhase.IMPACT);

      if (evaluate && inWindow && this.state === STATE_PLAY) {
        const reach = (inVortex ? spec.vortex.radius : spec.radius) + TARGET_HIT_RADIUS;
        // 對快照迭代：擊殺會 splice this.targets（索引跳號＝同一幀另一隻靶不被判定，
        // 雷擊那種單幀掃掠窗口錯過就是永久漏判），補靶又會 append（新靶不在
        // cast.hit 裡，同一發技能當幀就把它一起打了）。
        const list = this.targets.slice();
        for (let t = 0; t < list.length; t++) {
          const target = list[t];
          if (!target.alive) { continue; }
          if (cast.hit[target.id]) { continue; }

          let distance;
          if (inVortex) {
            // 龍捲風：以落點為圓心的圓（高度不比，龍捲有 8 公尺高）
            distance = distXZ(target.position.x, target.position.z, ability.position.x, ability.position.z);
          } else if (spec.shape === 'line') {
            // 光束：施法原點 → 目前鋒面的整條線
            distance = distToSegmentXZ(
              target.position.x, target.position.z,
              ability.origin.x, ability.origin.z,
              ability.position.x, ability.position.z
            );
          } else if (spec.shape === 'ball') {
            // 飛行體：判定跟著火球當下的頭部位置跑（三維），不是固定線段。
            // 用「上一幀頭部 → 這一幀頭部」的掃掠球：火球每秒 11.5 公尺，
            // 只比單點會在低幀率時整幀跳過靶。
            distance = distToSegment3D(
              target.position.x, target.position.y, target.position.z,
              cast.prevX, cast.prevY, cast.prevZ,
              ability.position.x, ability.position.y, ability.position.z
            );
          } else if (spec.shape === 'zone') {
            // 圓形指示器那兩招：落點為圓心
            distance = distXZ(target.position.x, target.position.z, ability.position.x, ability.position.z);
          } else {
            // 鋒面掃掠：上一幀位置 → 這一幀位置（高速技能才不會整幀跳過）
            distance = distToSegmentXZ(
              target.position.x, target.position.z,
              cast.prevX, cast.prevZ,
              ability.position.x, ability.position.z
            );
          }

          if (distance <= reach) {
            cast.hit[target.id] = true;
            this._applyHit(target, spec, killed);
          }
        }
      }

      cast.prevX = ability.position.x;
      cast.prevY = ability.position.y;
      cast.prevZ = ability.position.z;
    }

    // 移除與補靶延到這裡：迴圈期間 this.targets 不會被動到，
    // 補出來的新靶也不在任何 cast 的快照裡，當幀不會被誤傷。
    // （被打爆的靶在 _killTarget 就 alive=false，同一幀後續的 cast 會跳過它。）
    if (killed.length > 0) {
      for (let k = 0; k < killed.length; k++) { this._removeTarget(killed[k]); }
      this._spawnTargets();
    }
  }

  _applyHit(target, spec, killed) {
    const mult = Math.min(COMBO_MAX_MULT, 1 + this.combo * COMBO_RATE);
    const damage = Math.round(spec.damage * mult);

    target.hp -= damage;
    target.onHit();

    // 命中即得分（得分＝該次傷害值）
    this.score = Math.min(SCORE_CAP, this.score + damage);
    this.combo = Math.min(COMBO_CAP, this.combo + 1);
    if (this.combo > this.maxCombo) { this.maxCombo = this.combo; }
    this.comboTimer = COMBO_WINDOW;

    this._spawnDamageText(target, damage);

    if (target.hp <= 0) {
      this._killTarget(target, spec);
      killed.push(target);
    }
  }

  _killTarget(target, spec) {
    target.alive = false;

    _color.set(spec.accent);
    this.bursts.spawn(spec.burst, target.position, {
      radius: 0.6, endRadius: 5.2, life: 0.9, intensity: 1.35,
      colorA: _color, colorB: _color
    });
    this.shake.add(0.32, 1.8, 24);
    this.flash.trigger(_color, 0.22, 0.0004);

    this.score = Math.min(SCORE_CAP, this.score + KILL_BONUS);
    this.kills = Math.min(KILL_CAP, this.kills + 1);
    this.level = this.level + 1;
    // 移除與補靶由 _resolveHits 在迴圈結束後統一處理（alive=false 已足以讓後續 cast 跳過它）
  }

  /* ---------------- 靶 ---------------- */

  get _targetSpeed() {
    return Math.min(TARGET_SPEED_MAX, TARGET_SPEED_BASE + TARGET_SPEED_STEP * (this.level - 1));
  }

  _desiredTargetCount() {
    return this.level >= TWO_TARGET_LEVEL ? MAX_TARGETS : 1;
  }

  _spawnTargets() {
    if (this.state !== STATE_PLAY) { return; }
    const want = this._desiredTargetCount();
    while (this.targets.length < want) {
      this._targetSeq = this._targetSeq + 1;
      const accent = SKILLS[ELEMENTS[(this._targetSeq + this.level) % ELEMENTS.length]].accent;
      const target = new Target(this._targetSeq, this.level, accent);

      // 找一個離其他靶不要太近的落點，找不到就用最後一次的結果
      let x = 0;
      let z = 0;
      for (let attempt = 0; attempt < 12; attempt++) {
        const angle = Math.random() * Math.PI * 2;
        const radius = ARENA_INNER + Math.random() * (ARENA_OUTER - ARENA_INNER);
        x = Math.cos(angle) * radius;
        z = Math.sin(angle) * radius;
        let ok = true;
        for (let i = 0; i < this.targets.length; i++) {
          if (distXZ(x, z, this.targets[i].position.x, this.targets[i].position.z) < 5) { ok = false; break; }
        }
        if (ok) { break; }
      }

      target.place(x, z, this._targetSpeed);
      this.scene.add(target.group, target.shadowRing);
      this.targets.push(target);
      this._attachHealthBar(target);
    }
  }

  _updateTargets(dt) {
    const speed = this._targetSpeed;
    for (let i = 0; i < this.targets.length; i++) { this.targets[i].update(dt, speed); }
  }

  _removeTarget(target) {
    for (let i = this.targets.length - 1; i >= 0; i--) {
      if (this.targets[i] === target) { this.targets.splice(i, 1); }
    }
    this.scene.remove(target.group);
    this.scene.remove(target.shadowRing);
    if (target.hpEl && target.hpEl.parentNode) { target.hpEl.parentNode.removeChild(target.hpEl); }
    target.hpEl = null;
    target.dispose();
  }

  _clearTargets() {
    while (this.targets.length > 0) { this._removeTarget(this.targets[0]); }
  }

  /* ---------------- HTML overlay（血條 / 傷害數字） ---------------- */

  _attachHealthBar(target) {
    if (!this.overlay) { return; }
    const el = document.createElement('div');
    el.className = 'target-hp';
    el.innerHTML = '<i></i>';
    this.overlay.appendChild(el);
    target.hpEl = el;
    target.hpFill = el.querySelector('i');
    target.lastHpRatio = -1;
  }

  _spawnDamageText(target, damage) {
    if (!this.overlay) { return; }
    if (this._damageTexts.length >= MAX_DAMAGE_TEXTS) {
      const oldest = this._damageTexts.shift();
      if (oldest.el.parentNode) { oldest.el.parentNode.removeChild(oldest.el); }
    }
    const el = document.createElement('div');
    el.className = 'dmg-text';
    el.textContent = String(damage);
    this.overlay.appendChild(el);
    this._damageTexts.push({
      el: el,
      age: 0,
      x: target.position.x,
      y: target.position.y + 1.1,
      z: target.position.z,
      jitter: (Math.random() - 0.5) * 26
    });
  }

  _clearDamageTexts() {
    for (let i = 0; i < this._damageTexts.length; i++) {
      const item = this._damageTexts[i];
      if (item.el.parentNode) { item.el.parentNode.removeChild(item.el); }
    }
    this._damageTexts.length = 0;
  }

  _updateOverlay(raw) {
    if (!this.overlay) { return; }
    const w = this.stage.clientWidth;
    const h = this.stage.clientHeight;

    for (let i = 0; i < this.targets.length; i++) {
      const target = this.targets[i];
      if (!target.hpEl) { continue; }
      _v3.set(target.position.x, target.position.y + 2.15, target.position.z).project(this.camera);
      if (_v3.z > 1) {
        target.hpEl.style.display = 'none';
      } else {
        const x = (_v3.x * 0.5 + 0.5) * w;
        const y = (-_v3.y * 0.5 + 0.5) * h;
        target.hpEl.style.display = 'block';
        target.hpEl.style.transform = 'translate(-50%,-50%) translate(' + x.toFixed(1) + 'px,' + y.toFixed(1) + 'px)';
        const ratio = target.hpRatio;
        if (Math.abs(ratio - target.lastHpRatio) > 0.005) {
          target.lastHpRatio = ratio;
          target.hpFill.style.width = (ratio * 100).toFixed(1) + '%';
          target.hpFill.style.background = ratio > 0.5 ? '#4caf50' : (ratio > 0.22 ? '#ffb300' : '#e53935');
        }
      }
    }

    for (let i = this._damageTexts.length - 1; i >= 0; i--) {
      const item = this._damageTexts[i];
      item.age += raw;
      if (item.age >= 0.8) {
        if (item.el.parentNode) { item.el.parentNode.removeChild(item.el); }
        this._damageTexts.splice(i, 1);
        continue;
      }
      _v3b.set(item.x, item.y, item.z).project(this.camera);
      if (_v3b.z > 1) { item.el.style.display = 'none'; continue; }
      const t = item.age / 0.8;
      const x = (_v3b.x * 0.5 + 0.5) * w + item.jitter;
      const y = (-_v3b.y * 0.5 + 0.5) * h - t * 46;
      item.el.style.display = 'block';
      item.el.style.opacity = String(1 - t);
      item.el.style.transform = 'translate(-50%,-50%) translate(' + x.toFixed(1) + 'px,' + y.toFixed(1) + 'px)';
    }

    if (this._noticeTimer > 0) {
      this._noticeTimer -= raw;
      if (this._noticeTimer <= 0 && this.opt.notice) { this.opt.notice.classList.remove('show'); }
    }
  }

  /* ---------------- HUD ---------------- */

  _setText(el, value, force) {
    if (!el) { return; }
    const text = String(value);
    if (!force && el.__last === text) { return; }
    el.__last = text;
    el.textContent = text;
  }

  _syncHud(force) {
    const els = this.hudEls;
    if (!els) { return; }
    this._setText(els.score, this.score, force);
    this._setText(els.time, Math.ceil(this.timeLeft), force);
    this._setText(els.combo, this.combo, force);
    this._setText(els.maxCombo, this.maxCombo, force);
    this._setText(els.kills, this.kills, force);
    this._setText(els.level, this.level, force);
  }

  /* ---------------- 結束 ---------------- */

  _finish() {
    this.state = STATE_OVER;
    this.combo = 0;
    this._clearTargets();
    this._clearCasts();
    this.abilities.clear();
    this._clearPath();
    this.aim.cancel();
    this._syncHud(true);
    this._emitState();

    const result = {
      score: clamp(Math.round(this.score), 0, SCORE_CAP),
      kills: clamp(Math.round(this.kills), 0, KILL_CAP),
      combo: clamp(Math.round(this.maxCombo), 0, COMBO_CAP)
    };

    // 收尾多畫幾幀讓爆裂與粒子跑完，再停 rAF（待機不燒 GPU）
    this._settleTimer = window.setTimeout(() => {
      this._settleTimer = 0;
      if (this.state === STATE_OVER) { this._stopLoop(); this._renderOnce(); }
    }, 1200);

    if (typeof this.opt.onFinish === 'function') { this.opt.onFinish(result); }
  }

  _emitState() {
    if (typeof this.opt.onStateChange === 'function') { this.opt.onStateChange(this.state); }
  }

  /* ---------------- 效能保護 ---------------- */

  _watchPerformance(raw) {
    if (this._lowMode) { return; }
    this._fpsFrames = this._fpsFrames + 1;
    this._fpsTime = this._fpsTime + raw;
    if (this._fpsTime < 1) { return; }
    const fps = this._fpsFrames / this._fpsTime;
    this._fpsFrames = 0;
    this._fpsTime = 0;
    if (fps < FPS_LOW_THRESHOLD) {
      this._lowStreak = this._lowStreak + 1;
      if (this._lowStreak >= FPS_LOW_WINDOWS) { this._enterLowMode(); }
    } else {
      this._lowStreak = 0;
    }
  }

  /** FPS 連續低於 25 → 關 bloom 與後製、降 pixel ratio、少一點粒子。 */
  _enterLowMode() {
    this._lowMode = true;
    settings.post.bloomStrength = 0;
    settings.post.enabled = false;
    settings.global.particleCount = PARTICLE_SCALE_LOW;

    // 陰影：改 mapSize 之後一定要把舊的 render target dispose 掉，
    // 否則 three 會沿用既有的 4096² 貼圖，尺寸設定形同沒生效。
    // 離開流暢模式不還原（一局內不會來回切）。
    const sun = this.environment.sun;
    if (sun && sun.shadow) {
      sun.shadow.mapSize.set(SHADOW_MAP_LOW, SHADOW_MAP_LOW);
      if (sun.shadow.map) { sun.shadow.map.dispose(); sun.shadow.map = null; }
    }

    pixelRatioCap = PIXEL_RATIO_LOW;
    const ratio = this.renderer.targetPixelRatio();
    this.renderer.gl.setPixelRatio(ratio);
    this.renderer.gl.getSize(_size);
    this.post.setSize(_size.x, _size.y, this.renderer.gl.getPixelRatio());
    this.dust.setPixelRatio(this.renderer.gl.getPixelRatio());

    this.showNotice('已切換為流暢模式');
  }
}

/**
 * 建立遊戲。呼叫前請先用 isWebGL2Supported() 判斷，
 * 不支援時請顯示 2D 版導引，不要呼叫本函式。
 */
export function createGame(options) {
  return new Game(options);
}
