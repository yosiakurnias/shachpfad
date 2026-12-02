import {
  test, expect, sq, play, newTwoPlayerGame, playAll, drag, press, fen, loadFen, pieceOn, movesText,
} from './helpers.mjs';

const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

test('loads cleanly with title, header and start position', async ({ app: page }) => {
  await expect(page).toHaveTitle('Schachpfad');
  await expect(page.locator('.brand')).toContainText('Schachpfad');
  expect(await fen(page)).toBe(START);
  expect(await page.locator('.cb-piece').count()).toBe(32);
  await expect(page.locator('#status-text')).toHaveText('White to move');
});

test("R5 scholar's mate: checkmate banner, move list, board locked", async ({ app: page }) => {
  await playAll(page, ['e2e4', 'e7e5', 'f1c4', 'b8c6', 'd1h5', 'g8f6', 'h5f7']);
  const banner = page.locator('#result');
  await expect(banner).toBeVisible();
  await expect(page.locator('#result-title')).toHaveText('Checkmate — White wins');
  await expect(page.locator('#result-score')).toHaveText('1-0');
  expect(await movesText(page)).toBe('1. e4 e5 2. Bc4 Nc6 3. Qh5 Nf6 4. Qxf7#');
  await expect(sq(page, 'e8')).toHaveClass(/\bcheck\b/);
  // "View board" hides banner, status keeps the result, pieces can no longer move.
  await page.locator('#result-close').click();
  await expect(banner).toBeHidden();
  await expect(page.locator('#status-text')).toContainText('Checkmate');
  const before = await fen(page);
  await play(page, 'e8', 'f7');
  expect(await fen(page)).toBe(before);
  // New game from the controls resets.
  await newTwoPlayerGame(page);
  expect(await fen(page)).toBe(START);
});

test('R6 check is highlighted on the king and cleared after', async ({ app: page }) => {
  await playAll(page, ['e2e4', 'f7f5', 'd1h5']);
  await expect(sq(page, 'e8')).toHaveClass(/\bcheck\b/);
  await expect(page.locator('#status-text')).toHaveText('Black to move — check!');
  await play(page, 'g7', 'g6');
  await expect(page.locator('.cb-sq.check')).toHaveCount(0);
});

test('R1 illegal moves snap back with no state change', async ({ app: page }) => {
  // drag pawn three squares
  await drag(page, 'e2', 'e5');
  expect(await fen(page)).toBe(START);
  expect(await pieceOn(page, 'e2')).toBe('wp');
  expect(await pieceOn(page, 'e5')).toBeNull();
  // drag a black piece while it is White's turn
  await drag(page, 'e7', 'e5');
  expect(await fen(page)).toBe(START);
  expect(await pieceOn(page, 'e7')).toBe('bp');
  // tap-move to an illegal square just deselects
  await play(page, 'g1', 'g3');
  expect(await fen(page)).toBe(START);
  await expect(page.locator('.cb-sq.selected')).toHaveCount(0);
  expect(await movesText(page)).toBe('');
});

test('R2 castling both sides for both colours', async ({ app: page }) => {
  await loadFen(page, 'r3k2r/pppppppp/8/8/8/8/PPPPPPPP/R3K2R w KQkq - 0 1');
  await drag(page, 'e1', 'g1');
  await drag(page, 'e8', 'c8');
  expect(await pieceOn(page, 'g1')).toBe('wk');
  expect(await pieceOn(page, 'f1')).toBe('wr');
  expect(await pieceOn(page, 'h1')).toBeNull();
  expect(await pieceOn(page, 'c8')).toBe('bk');
  expect(await pieceOn(page, 'd8')).toBe('br');
  expect(await pieceOn(page, 'a8')).toBeNull();
  expect(await movesText(page)).toBe('1. O-O O-O-O');

  await loadFen(page, 'r3k2r/pppppppp/8/8/8/8/PPPPPPPP/R3K2R w KQkq - 0 1');
  await play(page, 'e1', 'c1');
  await play(page, 'e8', 'g8');
  expect(await pieceOn(page, 'c1')).toBe('wk');
  expect(await pieceOn(page, 'd1')).toBe('wr');
  expect(await pieceOn(page, 'g8')).toBe('bk');
  expect(await pieceOn(page, 'f8')).toBe('br');
  expect(await movesText(page)).toBe('1. O-O-O O-O');
});

test('R2 castling refused when blocked, through check, or after king moved', async ({ app: page }) => {
  // blocked: start position
  await drag(page, 'e1', 'g1');
  expect(await fen(page)).toBe(START);

  // through check: black rook on f2 covers f1 (kingside refused), queenside still fine
  await loadFen(page, 'r3k2r/8/8/8/8/8/5r2/R3K2R w KQkq - 0 1');
  const f1 = await fen(page);
  await press(page, 'e1');
  await expect(sq(page, 'g1')).not.toHaveClass(/\bdest\b/);
  await expect(sq(page, 'c1')).toHaveClass(/\bdest\b/);
  await press(page, 'e1'); // deselect
  await drag(page, 'e1', 'g1');
  expect(await fen(page)).toBe(f1);
  expect(await pieceOn(page, 'e1')).toBe('wk');

  // after the king has moved and come back
  await loadFen(page, 'r3k2r/p7/8/8/8/8/P7/R3K2R w KQkq - 0 1');
  await playAll(page, ['e1f1', 'a7a6', 'f1e1', 'a6a5']);
  const f2 = await fen(page);
  await drag(page, 'e1', 'g1');
  await drag(page, 'e1', 'c1');
  expect(await fen(page)).toBe(f2);
  expect(await pieceOn(page, 'e1')).toBe('wk');
});

test('R3 en passant allowed on the immediately following move', async ({ app: page }) => {
  await playAll(page, ['e2e4', 'a7a6', 'e4e5', 'd7d5']);
  await press(page, 'e5');
  await expect(sq(page, 'd6')).toHaveClass(/\bdest-capture\b/); // I3: shown as a capture
  await press(page, 'd6');
  expect(await pieceOn(page, 'd6')).toBe('wp');
  expect(await pieceOn(page, 'd5')).toBeNull();
  expect(await movesText(page)).toBe('1. e4 a6 2. e5 d5 3. exd6');
});

test('R3 en passant expires after one move', async ({ app: page }) => {
  await playAll(page, ['e2e4', 'a7a6', 'e4e5', 'd7d5', 'g1f3', 'b8c6']);
  const before = await fen(page);
  await press(page, 'e5');
  await expect(sq(page, 'd6')).not.toHaveClass(/\bdest/);
  await press(page, 'e5');
  await drag(page, 'e5', 'd6');
  expect(await fen(page)).toBe(before);
  expect(await pieceOn(page, 'd5')).toBe('bp');
});

test('R4 promotion to knight via in-page picker', async ({ app: page }) => {
  await loadFen(page, '8/P6k/8/8/8/8/8/K7 w - - 0 1');
  await play(page, 'a7', 'a8');
  const picker = page.locator('#promo');
  await expect(picker).toBeVisible();
  for (const b of await picker.locator('.promo-btn').all()) {
    const box = await b.boundingBox();
    expect(box.width).toBeGreaterThanOrEqual(44);
    expect(box.height).toBeGreaterThanOrEqual(44);
  }
  await picker.locator('.promo-btn[data-piece="n"]').click();
  await expect(picker).toBeHidden();
  expect(await pieceOn(page, 'a8')).toBe('wn');
  expect(await movesText(page)).toBe('1. a8=N');
});

test('R4 cancelling the promotion returns the pawn', async ({ app: page }) => {
  await loadFen(page, '8/P6k/8/8/8/8/8/K7 w - - 0 1');
  const before = await fen(page);
  await drag(page, 'a7', 'a8');
  await expect(page.locator('#promo')).toBeVisible();
  await page.locator('#promo-cancel').click();
  await expect(page.locator('#promo')).toBeHidden();
  expect(await fen(page)).toBe(before);
  expect(await pieceOn(page, 'a7')).toBe('wp');
  expect(await pieceOn(page, 'a8')).toBeNull();
  // and it still works afterwards (queen this time)
  await play(page, 'a7', 'a8');
  await page.locator('.promo-btn[data-piece="q"]').click();
  expect(await pieceOn(page, 'a8')).toBe('wq');
});

test('R5 stalemate', async ({ app: page }) => {
  await loadFen(page, 'k7/8/8/1Q6/8/8/8/K7 w - - 0 1');
  await play(page, 'b5', 'b6');
  await expect(page.locator('#result')).toBeVisible();
  await expect(page.locator('#result-title')).toHaveText('Draw by stalemate');
  await expect(page.locator('#result-score')).toHaveText('½-½');
});

test('R5 threefold repetition', async ({ app: page }) => {
  await playAll(page, ['g1f3', 'g8f6', 'f3g1', 'f6g8', 'g1f3', 'g8f6', 'f3g1']);
  await expect(page.locator('#result')).toBeHidden();
  await play(page, 'f6', 'g8');
  await expect(page.locator('#result')).toBeVisible();
  await expect(page.locator('#result-title')).toHaveText('Draw by threefold repetition');
});

test('R5 fifty-move rule', async ({ app: page }) => {
  await loadFen(page, 'k7/8/8/8/8/8/8/KR6 w - - 99 80');
  await expect(page.locator('#result')).toBeHidden();
  await play(page, 'b1', 'b2');
  await expect(page.locator('#result')).toBeVisible();
  await expect(page.locator('#result-title')).toHaveText('Draw by the fifty-move rule');
});

test('R5 insufficient material', async ({ app: page }) => {
  await loadFen(page, 'k7/8/8/8/8/8/1r6/K7 w - - 0 1');
  await play(page, 'a1', 'b2');
  await expect(page.locator('#result')).toBeVisible();
  await expect(page.locator('#result-title')).toHaveText('Draw — insufficient material');
});

test('I4 undo one ply at a time (also after game end)', async ({ app: page }) => {
  const undo = page.locator('#btn-undo');
  await expect(undo).toBeDisabled();
  await playAll(page, ['e2e4', 'e7e5']);
  await undo.click();
  expect(await movesText(page)).toBe('1. e4');
  expect(await pieceOn(page, 'e7')).toBe('bp');
  await expect(page.locator('#status-text')).toHaveText('Black to move');
  await expect(sq(page, 'e4')).toHaveClass(/last-move/);
  await undo.click();
  expect(await fen(page)).toBe(START);
  await expect(undo).toBeDisabled();
  await expect(page.locator('.cb-sq.last-move')).toHaveCount(0);

  // undo after checkmate removes the result and re-enables play
  await playAll(page, ['e2e4', 'e7e5', 'f1c4', 'b8c6', 'd1h5', 'g8f6', 'h5f7']);
  await expect(page.locator('#result')).toBeVisible();
  await undo.click();
  await expect(page.locator('#result')).toBeHidden();
  await expect(page.locator('#status-text')).toHaveText('White to move');
  await play(page, 'h5', 'f7');
  await expect(page.locator('#result')).toBeVisible();
});
