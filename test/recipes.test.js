import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";

const dir = new URL("../recipes/", import.meta.url);

test("레시피 파일의 형식과 사진이 올바르다", () => {
  const recipes = JSON.parse(readFileSync(new URL("recipes.json", dir), "utf8"));
  assert.equal(new Set(recipes.map((r) => r.id)).size, recipes.length, "id가 겹칩니다");
  for (const r of recipes) {
    assert.match(r.id, /^[a-z0-9-]+$/);
    assert.ok(r.name, r.id);
    assert.ok(r.ingredients.every((i) => i.name), `${r.id}: 재료 이름 없음`);
    for (const list of [r.steps, r.tips]) assert.ok(list.every((t) => typeof t === "string" && t), r.id);
    if (!r.photo) continue;
    assert.match(r.photo, /^[a-z0-9-]+\.(jpg|webp)$/);
    const file = new URL(r.photo, dir);
    assert.ok(existsSync(file), `${r.photo} 없음`);
    assert.ok(statSync(file).size < 500_000, `${r.photo}: 500KB보다 큽니다`);
    assert.ok(!readFileSync(file).includes("Exif\0\0"), `${r.photo}: 촬영 정보(위치 등)를 지워야 합니다`);
  }
});
