<?php
/**
 * 元素風暴 ELEMENTAL STORM — 排行榜 API
 *
 * 兩個動作：
 *   GET  ?act=top     取前 50 名
 *   POST ?act=submit  送出成績（JSON: {name, score, kills, combo}）
 *
 * 設計原則：
 *   - 不設 cookie、不用 session、不接任何分析工具
 *   - 不存原始 IP，只存「每日輪換鹽 + SHA-256」的雜湊，純粹用來擋洗榜，無法反查
 *   - 資料庫連線資訊放在 repo 外的 /etc/elemental-storm/config.php，公開原始碼裡沒有任何密碼
 *   - 這是純前端遊戲，分數擋不住有心人竄改；以下防護擋的是隨手洗榜，不是有備而來的作弊
 */

declare(strict_types=1);

header('Content-Type: application/json; charset=utf-8');
header('X-Content-Type-Options: nosniff');
header('Cache-Control: no-store');

const MAX_BODY_BYTES   = 1024;   // 成績 JSON 只有幾十位元組
const NAME_MAX_CHARS   = 12;
const TOP_LIMIT        = 50;
const RATE_WINDOW_SEC  = 60;     // 同一個 ip_hash 每 60 秒 1 筆
const RATE_DAILY_MAX   = 50;     // 且每日上限 50 筆
const SCORE_MIN        = 1;      // 0 分不上榜
const SCORE_MAX        = 99999;
const KILLS_MAX        = 99;
const COMBO_MAX        = 300;

/** 一律回固定訊息，不外洩內部錯誤 */
function fail(string $msg, int $code = 200): void {
    http_response_code($code);
    echo json_encode(['ok' => false, 'message' => $msg], JSON_UNESCAPED_UNICODE);
    exit;
}

function ok(array $data): void {
    echo json_encode(['ok' => true] + $data, JSON_UNESCAPED_UNICODE);
    exit;
}

$configPath = '/etc/elemental-storm/config.php';
if (!is_readable($configPath)) { fail('服務暫時無法使用'); }
$cfg = require $configPath;   // ['db_host','db_name','db_user','db_pass','hash_pepper']

try {
    $pdo = new PDO(
        sprintf('mysql:host=%s;dbname=%s;charset=utf8mb4', $cfg['db_host'], $cfg['db_name']),
        $cfg['db_user'], $cfg['db_pass'],
        [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION, PDO::ATTR_EMULATE_PREPARES => false]
    );
} catch (Throwable $e) {
    fail('服務暫時無法使用');
}

$act = isset($_GET['act']) ? (string)$_GET['act'] : '';

/* ---------------------------------------------------------------- 排行榜 */
if ($act === 'top') {
    try {
        $st = $pdo->prepare(
            'SELECT player_name, score, kills, best_combo, played_at
               FROM elemental_storm_score
              WHERE is_deleted = 0
              ORDER BY score DESC, played_at ASC
              LIMIT ' . TOP_LIMIT
        );
        $st->execute();
        $rows = [];
        $rank = 0;
        $prevScore = null;
        $prevRank = 0;
        foreach ($st->fetchAll(PDO::FETCH_ASSOC) as $i => $r) {
            // 同分同名次（與遊戲內的名次語意一致）
            $score = (int)$r['score'];
            if ($prevScore !== null && $score === $prevScore) { $rank = $prevRank; }
            else { $rank = $i + 1; $prevRank = $rank; $prevScore = $score; }
            $rows[] = [
                'rank'   => $rank,
                'name'   => (string)$r['player_name'],
                'score'  => $score,
                'kills'  => (int)$r['kills'],
                'combo'  => (int)$r['best_combo'],
                'played' => date('Y/m/d', strtotime((string)$r['played_at'])),
            ];
        }
        ok(['rows' => $rows]);
    } catch (Throwable $e) {
        fail('排行榜載入失敗');
    }
}

/* ------------------------------------------------------------ 送出成績 */
if ($act === 'submit') {
    if (($_SERVER['REQUEST_METHOD'] ?? '') !== 'POST') { fail('方法不正確'); }

    $raw = file_get_contents('php://input', false, null, 0, MAX_BODY_BYTES + 1);
    if ($raw === false) { fail('讀取失敗'); }
    if (strlen($raw) > MAX_BODY_BYTES) { fail('資料過長'); }

    $in = json_decode($raw, true);
    if (!is_array($in)) { fail('成績資料有誤'); }

    // --- 暱稱：去 HTML 與控制字元、正規化空白、限長 ---
    $name = isset($in['name']) && is_string($in['name']) ? $in['name'] : '';
    $name = strip_tags($name);
    $name = preg_replace('/[\x00-\x1F\x7F]/u', '', $name) ?? '';
    $name = preg_replace('/\s+/u', ' ', $name) ?? '';
    $name = trim($name);
    if ($name === '' || mb_strlen($name, 'UTF-8') > NAME_MAX_CHARS) { fail('暱稱長度需為 1～12 字'); }
    // 全符號或全空白的暱稱不收
    if (preg_match('/^[\p{P}\p{S}\s]+$/u', $name)) { fail('暱稱不能只有符號'); }

    // --- 髒話過濾：命中直接退件，不做消音替換（避免變成貓捉老鼠）---
    $blocked = require __DIR__ . '/blocklist.php';
    $needle = mb_strtolower($name, 'UTF-8');
    foreach ($blocked as $word) {
        if ($word !== '' && mb_strpos($needle, $word) !== false) { fail('暱稱包含不適當的字詞'); }
    }

    // --- 數值：必須是整數，不接受字串或其他型別 ---
    foreach (['score', 'kills', 'combo'] as $k) {
        if (isset($in[$k]) && !is_int($in[$k])) { fail('成績資料有誤'); }
    }
    $score = isset($in['score']) ? (int)$in['score'] : 0;
    $kills = isset($in['kills']) ? (int)$in['kills'] : 0;
    $combo = isset($in['combo']) ? (int)$in['combo'] : 0;
    if ($score < SCORE_MIN || $score > SCORE_MAX) { fail('這局沒有得分，就不上榜了'); }
    if ($kills < 0 || $kills > KILLS_MAX || $combo < 0 || $combo > COMBO_MAX) { fail('成績資料有誤'); }

    // --- IP 只取雜湊：每日輪換鹽 + 站台 pepper，無法反查 ---
    $ip = (string)($_SERVER['REMOTE_ADDR'] ?? '');
    $ipHash = hash('sha256', $cfg['hash_pepper'] . '|' . date('Y-m-d') . '|' . $ip);

    // --- 裝置粗分類（只存 desktop/mobile/tablet，不存完整 UA）---
    $ua = (string)($_SERVER['HTTP_USER_AGENT'] ?? '');
    $uaClass = 'desktop';
    if (preg_match('/iPad|Tablet/i', $ua))       { $uaClass = 'tablet'; }
    elseif (preg_match('/Mobile|Android/i', $ua)) { $uaClass = 'mobile'; }

    try {
        // --- 頻率限制：60 秒 1 筆、每日 50 筆 ---
        $st = $pdo->prepare(
            'SELECT COUNT(*) FROM elemental_storm_score
              WHERE ip_hash = ? AND played_at > (NOW() - INTERVAL ? SECOND)'
        );
        $st->execute([$ipHash, RATE_WINDOW_SEC]);
        if ((int)$st->fetchColumn() > 0) { fail('送出太頻繁，請稍後再試'); }

        $st = $pdo->prepare(
            'SELECT COUNT(*) FROM elemental_storm_score
              WHERE ip_hash = ? AND played_at >= CURDATE()'
        );
        $st->execute([$ipHash]);
        if ((int)$st->fetchColumn() >= RATE_DAILY_MAX) { fail('今天送出的次數已達上限'); }

        // --- 寫入（時間一律取伺服器端，不信任前端）---
        $st = $pdo->prepare(
            'INSERT INTO elemental_storm_score
                (player_name, score, kills, best_combo, played_at, ip_hash, user_agent_class, is_deleted)
             VALUES (?, ?, ?, ?, NOW(), ?, ?, 0)'
        );
        $st->execute([$name, $score, $kills, $combo, $ipHash, $uaClass]);

        // --- 回名次：分數比我高的人數 + 1 ---
        $st = $pdo->prepare(
            'SELECT COUNT(*) FROM elemental_storm_score WHERE is_deleted = 0 AND score > ?'
        );
        $st->execute([$score]);
        $rank = (int)$st->fetchColumn() + 1;

        ok(['rank' => $rank, 'onBoard' => $rank <= TOP_LIMIT]);
    } catch (Throwable $e) {
        fail('儲存失敗');
    }
}

fail('未知的動作');
