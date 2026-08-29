# lib/elemental — 第三方程式碼來源與改動說明

> ⚠️ **`LinearAbiltyCastingThreeJS` 的 `Abilty` 不是錯字**——那是上游 repo 的實際名稱（作者自己拼錯，GitHub API 查證：`achrefelouafi/LinearAbiltyCastingThreeJS`）。改成 `Ability` 會讓授權標示與連結全部失效，**任何 review 抓到都不要改**。

`elemental.bundle.js` 是**打包產物**，不是手寫檔案。要改它請照本檔最後一節重新產生，
不要直接編輯（minify 過的檔案改不動，也會讓來源與產物對不起來）。

---

## 一、來源

| 項目 | 內容 |
|---|---|
| 上游專案 | Elemental Sandbox（repo 名 `LinearAbiltyCastingThreeJS`） |
| Repo URL | https://github.com/achrefelouafi/LinearAbiltyCastingThreeJS |
| 授權 | MIT（原文見同目錄 `LICENSE` 與 `licenses.txt`，一字未改；`Copyright (c) 2026 mohamedachrefelouafi`） |
| 取得日 | 2026-08-28（原始碼快照下載於 2026-08-22） |
| 上游版本 | `main` 分支 tip commit `ba61847cb6887e5ccae9cd591e6390082cac5f05`（2026-08-22 13:44 UTC），`package.json` 版本 `1.0.0` |
| 版本比對 | 本機快照與該 commit 的 `src/config/settings.js`、`src/abilities/GlacierAbility.js` 逐位元組 sha256 相同 |
| 相依 | three.js **r185**（`three@0.185.1`，MIT，Copyright 2010-2026 Three.js Authors），含 `examples/jsm` 的 `OrbitControls`、`EffectComposer`／`RenderPass`／`ShaderPass`／`UnrealBloomPass`／`OutputPass`、`RoomEnvironment` |

產物核對：

| 檔案 | bytes | sha256 |
|---|---|---|
| `elemental.bundle.js` | 1,103,672 | `304f22911fc99febc8505044ebb1b005f2e1f95e3109013f83f6b6c4f8ca7fb2` |

（2026-08-28 第二版：加上 `--banner:js=` 的授權標頭後重打包。把開頭 1,954 bytes 的 banner
切掉之後，其餘位元組與第一版 `703397c2…` 完全相同——只多了授權文字，程式碼一個位元組沒動。）

---

## 二、逐項改動清單

### 2-1 上游原始碼：**一行都沒有改**

`src/**` 全部維持上游原樣（含 `src/config/settings.js` 的六個技能 `ice / thunder / meteor /
beam / snare / glacier`，**一個都沒裁**）。所有調整都做在 pumo 自己的遊戲層
`js/elemental-storm.js`，或在執行期改 `settings` 這個活物件的值，不動 vendored 檔案。

### 2-2 打包時排除（不是刪改，是「沒有被 import 進來」）

打包進入點只 re-export 遊戲層要用的子系統，其餘模組因為沒有人參照而被 esbuild 搖掉：

| 未進 bundle | 原因 |
|---|---|
| `src/core/App.js` | 跟 HUD／LoadingScreen／CharacterController 綁死十幾處。遊戲層自己寫一支薄 App，只抄它的組裝順序與每幀更新次序 |
| `src/main.js` | 上游的頁面啟動器，pumo 的頁面自己啟動 |
| `src/ui/**`（HUD、Editor、styles.css）| 上游的 HUD 與即時參數編輯器，本頁用自己的 HTML／CSS |
| `src/loaders/AssetLoader.js` | 只用來載 HDR／FBX／貼圖，本頁不載任何外部素材 |
| `src/animation/CharacterController.js` | 本頁沒有角色 |
| `src/world/ContactShadows.js` | 只渲染角色所在的 `LAYER.CONTACT`，沒角色等於每幀白渲染 |
| `src/archive/**` | 上游自己標為封存的舊實作 |

實際核對（`grep -c` 於 bundle 內）：`CharacterController`／`AssetLoader`／`ContactShadows`／
`FBXLoader`／`RGBELoader`／`lil-gui` 皆為 0 次。

### 2-3 上游會抓外部檔的路徑，本頁一律不走

上游有三種外部素材，本頁**都不使用**，也因此 `public/`（`hdri/`、`models/`、`textures/`）整包
沒有帶進 pumo：

| 上游素材 | 本頁作法 |
|---|---|
| HDRI `./hdri/spruit_sunrise.hdr` | 改用 `three/addons/environments/RoomEnvironment.js` ＋ `PMREMGenerator` 產生程序化環境光。**拿掉 HDRI 會開兩個破口，兩個都補了**：<br>① `App.js:243` 原本把 `environment.equirect` 灌進 `frame.uEnvMap`，`GlacierMaterial` 直接 `texture2D(uEnvMap,…)` 取反射 → 不餵就冰的反射全黑。遊戲層改餵一張 64×32 的 `CanvasTexture` 漸層（等距長方投影）。<br>② `Environment.js` 的 `scene.environment` 沒了會讓全場 `MeshStandardMaterial` 變暗變平 → 遊戲層把 PMREM 產物指定給 `scene.environment` |
| 角色模型 `./models/*.fbx`、`diffuse.png` | 不載（無角色）。`AimController` 的施法原點改成場中固定的法陣 |
| 地板石材 `./textures/cathedral/*.jpg` | 不呼叫 `Ground.loadTextures()` → `Ground.textures` 保持 `null`、`_setTextured` 早退，shader 自動走程序化石地分支。**`Ground.js` 本身沒動**。<br>⚠️ bundle 裡仍看得到字串 `./textures/cathedral/color.jpg`：那是 `Ground.js` 的模組層常數 `TEXTURE_URLS`，只有 `loadTextures()` 會讀，本頁不呼叫該方法，**不會發出任何網路請求** |

### 2-4 執行期參數調整（改的是 `settings` 物件的值，不是原始碼）

由 `js/elemental-storm.js` 的 `_applySceneTuning()` 統一設定：鏡頭距離／FOV／
`targetHeight`／`autoFrame`、bloom 三個參數（上游預設 `bloomStrength` 0.03 幾乎等於關著）、
`global.particleCount`。FPS 連續低於 25 時另外會關 bloom 與後製並降 pixel ratio。

`Renderer` 有兩個「整頁滿版」假設，遊戲層用**子類別覆寫**處理，同樣沒動 vendored 檔案：
`targetPixelRatio()` 的上限 1.75 → 1.5（流暢模式 1.0）、`handleResize` 寫死
`window.innerWidth/Height` → 改讀頁面裡的舞台盒尺寸。

### 2-5 本頁自己加的東西（上游完全沒有）

- **命中偵測**：上游只有視覺，沒有任何碰撞概念。判定全寫在 `js/elemental-storm.js`
  的 `SKILLS` 常數表與 `_resolveHits()`。
- **靶、血條、傷害數字、關卡、計分、連擊、冷卻 UI**。
- **WebGL2 能力偵測**（three r185 只支援 WebGL2）。

---

## 三、重新產生 bundle

開發工作區需要上游 `src/`（本 repo 未收錄）與 `three@0.185.1`：

```bash
# 1. 取上游原始碼（用上表的 commit，才會產出同一份 bundle）
git clone https://github.com/achrefelouafi/LinearAbiltyCastingThreeJS.git
cd LinearAbiltyCastingThreeJS
git checkout ba61847cb6887e5ccae9cd591e6390082cac5f05

# 2. 裝相依
npm install three@0.185.1

# 3. 放進入點：把本檔第四節的 entry.js 原始碼，原樣存成本目錄的 entry.js

# 4. 放授權標頭：把本檔第五節的 banner 原文，原樣存成本目錄的 banner.txt

# 5. 打包（兩個授權旗標都要帶）
npx esbuild entry.js --bundle --format=esm --minify --legal-comments=eof \
    --banner:js="$(cat banner.txt)" --outfile=elemental.bundle.js

# 6. 蓋到 pumo，並把本檔「產物核對」那張表的 bytes / sha256 一起更新
cp elemental.bundle.js <pumo>/lib/elemental/elemental.bundle.js
```

⚠️ Windows 實作備忘：`npx esbuild` 走的是 `.cmd` shim，**帶換行的 `--banner:js=` 參數會被吃掉**
（實測 esbuild 會忽略 `--outfile` 直接把結果印到 stdout）。在 Windows 上請先
`npm i -D esbuild@0.28.2`，改呼叫真正的執行檔
`./node_modules/@esbuild/win32-x64/esbuild.exe`，參數完全一樣。

⚠️ **`--legal-comments=eof` 與 `--banner:js=` 兩個都不可省略**（2026-08-28 授權覆核結論）：

- `--legal-comments=eof` 保住 three.js 那段 `@license` 標頭（`--minify` 預設會刪掉），
  搬到檔尾。檢查：`tail -c 400 elemental.bundle.js` 看得到 `Bundled license information`。
- `--banner:js=` 補的是**上游的 MIT 全文**。上游 `src/**` 逐檔沒有授權 header，
  `--legal-comments=eof` 對它無物可留——第一版 bundle 內 `mohamedachrefelouafi` 出現
  **0 次**，等於每個瀏覽器抓一次 bundle 就散布一份沒有授權文字的副本，違反 MIT
  「須隨副本附上版權聲明與授權條款」。加了 banner 之後 `Copyright` 出現 3 次
  （上游 MIT 全文、banner 內的 three 版權行、檔尾 three 的 SPDX 標頭）。

banner 的內容就是**下面第五節那段原文**，逐字元存成 `banner.txt` 再餵給 esbuild。
另外 `lib/elemental/licenses.txt` 是同一份授權全文的可下載版本，
`elemental-storm.html` 底部的「3D 特效改作自開源專案 LinearAbiltyCastingThreeJS（MIT）」
連過去。**`.txt` 是刻意選的**：線上 IIS 對 `.md` 與無副檔名的檔案（`LICENSE`／`NOTICE.md`）
一律回 404，只有 `.txt` 拿得到。

⚠️ **升 bundle 版本（換上游 commit 或換 three 版本）時，要重驗這兩處私有 API 的用法**：
`js/elemental-storm.js` 的 `_capDecals()` 用了 `DecalSystem.active` 與
`DecalSystem._poolFor()`、`_onCast()` 走的是 `AbilityManager` 的內部狀態。
兩處目前與上游 `ba61847` 逐行相同，但都不是上游對外承諾的介面，升版本可能無聲失效。

## 四、打包進入點 `entry.js`

```js
/* ---- three 本體與 addons ---- */
export * as THREE from 'three';
export { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';

/* ---- 核心 ---- */
export { Renderer } from './src/core/Renderer.js';
export { Time } from './src/core/Time.js';
export { CameraRig } from './src/core/CameraRig.js';
export { frame } from './src/core/FrameUniforms.js';
export { LAYER } from './src/core/Layers.js';

/* ---- 場景 ---- */
export { Environment } from './src/world/Environment.js';
export { Ground } from './src/world/Ground.js';
export { DustMotes } from './src/world/DustMotes.js';

/* ---- 共用特效服務 ---- */
export { ParticleEngine } from './src/particles/ParticleEngine.js';
export { LightPool } from './src/effects/LightPool.js';
export { DecalSystem } from './src/effects/GroundDecals.js';
export { FissureSystem } from './src/effects/GroundFissures.js';
export { BurstSystem, BurstMode } from './src/effects/BurstSphere.js';
export { CameraShake } from './src/effects/CameraShake.js';
export { ScreenFlash } from './src/effects/ScreenFlash.js';

/* ---- 技能與後製 ---- */
export { AbilityManager } from './src/abilities/AbilityManager.js';
export { AbilityPhase } from './src/abilities/Ability.js';
export { PostProcessing } from './src/postprocessing/PostProcessing.js';

/* ---- 輸入與瞄準 ---- */
export { InputManager } from './src/input/InputManager.js';
export { AimController } from './src/input/AimController.js';

/* ---- 設定 ---- */
export { settings, ELEMENTS } from './src/config/settings.js';
```

---

## 五、打包用的授權標頭 `banner.txt`

原樣存檔（含開頭的 `/*!` 與結尾的 `*/`），全 ASCII，不要改成中文或加入其他字元——
改動會讓 bundle 的 sha256 對不上本檔記錄的值。

```
/*!
 * elemental.bundle.js - bundled third-party code (see lib/elemental/NOTICE.md)
 * Full license texts are also served at: lib/elemental/licenses.txt
 *
 * ---------------------------------------------------------------------------
 * 1) Elemental Sandbox (repo: LinearAbiltyCastingThreeJS)
 *    https://github.com/achrefelouafi/LinearAbiltyCastingThreeJS
 * ---------------------------------------------------------------------------
 *
 * MIT License
 *
 * Copyright (c) 2026 mohamedachrefelouafi
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 *
 * ---------------------------------------------------------------------------
 * 2) three.js r185 (three@0.185.1) - The MIT License
 *    Copyright 2010-2026 Three.js Authors - SPDX-License-Identifier: MIT
 *    https://github.com/mrdoob/three.js - full text in lib/elemental/licenses.txt
 * ---------------------------------------------------------------------------
 */
```

---

## 六、相關文件

- 功能規範：`.claude/skills/stress-relief-game/SKILL.md`
- 使用它的頁面：`elemental-storm.html`、`js/elemental-storm.js`
- 對外可讀的授權全文：`lib/elemental/licenses.txt`（頁面底部連過去）
