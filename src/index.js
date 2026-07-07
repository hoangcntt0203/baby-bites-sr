require("dotenv").config();

const express = require("express");
const { GoogleGenerativeAI } = require("@google/generative-ai");

// ============================================================
// Config
// ============================================================
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const API_KEY = process.env.API_KEY || "";

if (!GEMINI_API_KEY) {
  throw new Error("GEMINI_API_KEY environment variable is required");
}

const genAI = new GoogleGenerativeAI(GEMINI_API_KEY);
const model = genAI.getGenerativeModel({ model: "gemini-3-flash-preview" });

const app = express();
app.use(express.json({ limit: "1mb" }));

// ============================================================
// Auth middleware
// ============================================================
app.use((req, res, next) => {
  if (req.path === "/health") return next();
  if (!API_KEY) return next();
  const token = req.headers["x-api-key"];
  if (token !== API_KEY) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  next();
});

// ============================================================
// Health check
// ============================================================
app.get("/health", (_req, res) => {
  res.json({ status: "ok" });
});

// ============================================================
// 1. POST /api/generate-meal-plan
// ============================================================
app.post("/api/generate-meal-plan", async (req, res) => {
  try {
    const { ageInMonths, teethCount, feedingMethod, allergies } = req.body;
    validateRequired({ ageInMonths, teethCount, feedingMethod });

    const prompt = buildMealPlanPrompt(ageInMonths, teethCount, feedingMethod, allergies ?? []);

    const meals = await callGemini({
      prompt,
      schema: MEAL_PLAN_SCHEMA,
      maxOutputTokens: 32768,
      temperature: 0.7,
    });

    if (!Array.isArray(meals) || meals.length !== 21) {
      const err = new Error(`Expected 21 meals, got ${meals?.length ?? 0}`);
      err.statusCode = 502;
      throw err;
    }

    res.json({ meals });
  } catch (e) {
    handleError(res, e);
  }
});

// ============================================================
// 2. POST /api/swap-suggestions
// ============================================================
app.post("/api/swap-suggestions", async (req, res) => {
  try {
    const { currentMealName, mealType, ageInMonths, teethCount, feedingMethod, allergies } = req.body;
    validateRequired({ currentMealName, mealType, ageInMonths, teethCount, feedingMethod });

    const prompt = buildSwapSuggestionsPrompt({
      currentMealName,
      mealType,
      ageInMonths,
      teethCount,
      feedingMethod,
      allergies: allergies ?? [],
    });

    const suggestions = await callGemini({
      prompt,
      schema: SWAP_SUGGESTIONS_SCHEMA,
      maxOutputTokens: 16384,
      temperature: 0.8,
    });

    if (!Array.isArray(suggestions) || suggestions.length === 0) {
      const err = new Error(`Invalid suggestions: got ${suggestions?.length ?? 0}`);
      err.statusCode = 502;
      throw err;
    }

    res.json({ suggestions });
  } catch (e) {
    handleError(res, e);
  }
});

// ============================================================
// 3. POST /api/replacement-meal
// ============================================================
app.post("/api/replacement-meal", async (req, res) => {
  try {
    const { mealType, date, ageInMonths, teethCount, feedingMethod, allergies, excludeIngredients } = req.body;
    validateRequired({ mealType, ageInMonths });

    const prompt = buildReplacementMealPrompt({
      mealType,
      date,
      ageInMonths,
      teethCount: teethCount ?? 0,
      feedingMethod: feedingMethod ?? "truyen thong",
      allergies: allergies ?? [],
      excludeIngredients: excludeIngredients ?? [],
    });

    const meal = await callGemini({
      prompt,
      schema: MEAL_SCHEMA,
      maxOutputTokens: 4096,
      temperature: 0.7,
    });

    if (!meal?.meal_name || !meal?.cooking_steps) {
      const err = new Error("Invalid meal structure from Gemini");
      err.statusCode = 502;
      throw err;
    }

    res.json({ meal });
  } catch (e) {
    handleError(res, e);
  }
});

// ============================================================
// 4. POST /api/recognize-ingredients  (Pha 1 — vision)
//    Nhan dien nguyen lieu thuc pham tu (cac) buc anh.
//    Body: { imageBase64: string, mimeType?: string }
//    Tra ve: { ingredients: [{ name, confidence }] }
//    Mang rong la KET QUA HOP LE (anh khong co thuc pham) — KHONG phai 502.
// ============================================================
app.post("/api/recognize-ingredients", async (req, res) => {
  try {
    const { imageBase64, mimeType } = req.body;
    if (!imageBase64 || typeof imageBase64 !== "string") {
      const err = new Error("imageBase64 (base64 string) is required");
      err.statusCode = 400;
      throw err;
    }

    const prompt = buildRecognizeIngredientsPrompt();
    const ingredients = await callGemini({
      prompt,
      schema: RECOGNIZE_INGREDIENTS_SCHEMA,
      maxOutputTokens: 2048,
      temperature: 0.2,
      imageBase64,
      mimeType: mimeType || "image/jpeg",
    });

    if (!Array.isArray(ingredients)) {
      const err = new Error("Invalid ingredients shape from Gemini");
      err.statusCode = 502;
      throw err;
    }

    res.json({ ingredients });
  } catch (e) {
    handleError(res, e);
  }
});

// ============================================================
// 5. POST /api/suggestions-from-ingredients  (Pha 2 — text)
//    Goi y mon nau duoc tu nguyen lieu me dang co.
//    Body: { mealType, ingredients[], ageInMonths, teethCount, feedingMethod, allergies[] }
//    Tra ve: { suggestions: [...] } (moi mon them truong extra_ingredients)
// ============================================================
app.post("/api/suggestions-from-ingredients", async (req, res) => {
  try {
    const { mealType, ingredients, ageInMonths, teethCount, feedingMethod, allergies } = req.body;
    validateRequired({ mealType, ageInMonths, teethCount, feedingMethod });

    if (!Array.isArray(ingredients) || ingredients.length === 0) {
      const err = new Error("ingredients must be a non-empty array");
      err.statusCode = 400;
      throw err;
    }

    const prompt = buildSuggestionsFromIngredientsPrompt({
      mealType,
      ingredients,
      ageInMonths,
      teethCount,
      feedingMethod,
      allergies: allergies ?? [],
    });

    const suggestions = await callGemini({
      prompt,
      schema: SUGGESTIONS_FROM_INGREDIENTS_SCHEMA,
      maxOutputTokens: 16384,
      temperature: 0.8,
    });

    if (!Array.isArray(suggestions) || suggestions.length === 0) {
      const err = new Error(`Invalid suggestions: got ${suggestions?.length ?? 0}`);
      err.statusCode = 502;
      throw err;
    }

    res.json({ suggestions });
  } catch (e) {
    handleError(res, e);
  }
});

// ============================================================
// Start server (local / VPS) + Export for Vercel
// ============================================================
if (!process.env.VERCEL) {
  const PORT = process.env.PORT || 3000;
  app.listen(PORT, () => {
    console.log(`[Baby Bites] Server running on port ${PORT}`);
  });
}

module.exports = app;

// ============================================================
// SCHEMAS
// ============================================================
const COOKING_STEPS_SCHEMA = {
  type: "OBJECT",
  properties: {
    ingredients_with_amounts: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          name: { type: "STRING" },
          amount: { type: "STRING" },
        },
        required: ["name", "amount"],
      },
    },
    steps: { type: "ARRAY", items: { type: "STRING" } },
    tips: { type: "STRING" },
    prep_time_minutes: { type: "INTEGER" },
  },
  required: ["ingredients_with_amounts", "steps", "tips", "prep_time_minutes"],
};

const MEAL_SCHEMA = {
  type: "OBJECT",
  properties: {
    meal_name: { type: "STRING" },
    ingredients: { type: "ARRAY", items: { type: "STRING" } },
    main_protein: { type: "STRING", nullable: true },
    texture: { type: "STRING" },
    description: { type: "STRING" },
    cooking_steps: COOKING_STEPS_SCHEMA,
  },
  required: ["meal_name", "ingredients", "texture", "description", "cooking_steps"],
};

const MEAL_PLAN_ITEM_SCHEMA = {
  type: "OBJECT",
  properties: {
    day: { type: "INTEGER" },
    meal_type: { type: "STRING", enum: ["main1", "main2", "snack"] },
    meal_name: { type: "STRING" },
    ingredients: { type: "ARRAY", items: { type: "STRING" } },
    main_protein: { type: "STRING", nullable: true },
    texture: { type: "STRING" },
    description: { type: "STRING" },
    cooking_steps: COOKING_STEPS_SCHEMA,
  },
  required: [
    "day",
    "meal_type",
    "meal_name",
    "ingredients",
    "texture",
    "description",
    "cooking_steps",
  ],
};

const MEAL_PLAN_SCHEMA = { type: "ARRAY", items: MEAL_PLAN_ITEM_SCHEMA };
const SWAP_SUGGESTIONS_SCHEMA = { type: "ARRAY", items: MEAL_SCHEMA };

// Pha 2: giong MEAL_SCHEMA nhung them `extra_ingredients` — nhung thu CHUA co
// trong danh sach me dang co, can mua them. `ingredients` van la danh sach day
// du (app parser hien tai van doc truong nay).
const INGREDIENT_SUGGESTION_ITEM_SCHEMA = {
  type: "OBJECT",
  properties: {
    meal_name: { type: "STRING" },
    ingredients: { type: "ARRAY", items: { type: "STRING" } },
    extra_ingredients: { type: "ARRAY", items: { type: "STRING" } },
    main_protein: { type: "STRING", nullable: true },
    texture: { type: "STRING" },
    description: { type: "STRING" },
    cooking_steps: COOKING_STEPS_SCHEMA,
  },
  required: ["meal_name", "ingredients", "texture", "description", "cooking_steps"],
};
const SUGGESTIONS_FROM_INGREDIENTS_SCHEMA = {
  type: "ARRAY",
  items: INGREDIENT_SUGGESTION_ITEM_SCHEMA,
};

// Pha 1: danh sach nguyen lieu nhan dien duoc, kem do tin cay de app to mau
// canh bao nhung muc khong chac chan cho me kiem tra lai.
const RECOGNIZE_INGREDIENTS_SCHEMA = {
  type: "ARRAY",
  items: {
    type: "OBJECT",
    properties: {
      name: { type: "STRING" },
      confidence: { type: "STRING", enum: ["cao", "trung_binh", "thap"] },
    },
    required: ["name", "confidence"],
  },
};

// ============================================================
// GEMINI CALLER
// ============================================================
async function callGemini({ prompt, schema, maxOutputTokens, temperature, imageBase64, mimeType }) {
  let lastError;

  // Vision: dinh kem anh nhu mot inlineData part ben canh text.
  const parts = [{ text: prompt }];
  if (imageBase64) {
    parts.push({
      inlineData: { data: imageBase64, mimeType: mimeType || "image/jpeg" },
    });
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const result = await model.generateContent({
        contents: [{ role: "user", parts }],
        generationConfig: {
          responseMimeType: "application/json",
          responseSchema: schema,
          maxOutputTokens,
          temperature,
        },
      });

      const response = result.response;
      const candidate = response.candidates?.[0];

      if (!candidate) {
        throw new Error("No candidate in Gemini response");
      }

      if (candidate.finishReason !== "STOP") {
        console.error("[Gemini] Abnormal finish:", {
          finishReason: candidate.finishReason,
          safetyRatings: candidate.safetyRatings,
          usage: response.usageMetadata,
        });
        throw new Error(`Gemini stopped abnormally: ${candidate.finishReason}`);
      }

      const text = candidate.content?.parts?.[0]?.text;
      if (!text?.trim()) {
        throw new Error("Empty text in Gemini response");
      }

      // Log token usage cho monitoring
      console.log("[Gemini] Usage:", response.usageMetadata);

      return parseJson(text);
    } catch (e) {
      lastError = e;
      console.warn(`[Gemini] Attempt ${attempt + 1} failed:`, e.message);
      if (attempt === 0) {
        // Backoff trước khi retry
        await new Promise((r) => setTimeout(r, 800));
      }
    }
  }

  const err = new Error(`Gemini failed after retries: ${lastError?.message}`);
  err.statusCode = 502;
  throw err;
}

// ============================================================
// PROMPT BUILDERS
// ============================================================
function buildMealPlanPrompt(ageInMonths, teethCount, feedingMethod, allergies) {
  const allergyText = formatAllergies(allergies);
  const { stage, textureGuide, portionGuide, amountGuide, teethNote } = getAgeGuidance(
    ageInMonths,
    teethCount
  );
  const methodGuide = getMethodGuide(feedingMethod);

  return `Ban la chuyen gia dinh duong nhi khoa Viet Nam, am hieu khuyen nghi cua WHO va Vien Dinh Duong Quoc Gia. Hay tao thuc don an dam 7 ngay (21 bua) cho be theo thong tin sau:

[THONG TIN BE]
- Tuoi: ${ageInMonths} thang
- Giai doan: ${stage}
- So rang: ${teethCount} (${teethNote})
- Phuong phap an dam: ${feedingMethod}
- Di ung: ${allergyText}

${getSafetyRules(ageInMonths, allergyText)}

[QUY TAC VE CAU TRUC MON AN]
${textureGuide}
Khau phan tham khao: ${portionGuide}
Dinh luong tham khao moi bua chinh: ${amountGuide}

[PHUONG PHAP AN DAM]
${methodGuide}

[QUY TAC DINH DUONG]
1. Moi bua chinh phai du 4 nhom chat:
   - Tinh bot: gao, yen mach, khoai lang, khoai tay, bi do, mi, bun, banh mi
   - Dam dong vat hoac thuc vat: thit heo, thit bo, thit ga, ca (ca hoi, ca loc, ca thu nho), tom, trung, dau hu, dau xanh, dau lang
   - Rau cu: rau muong, rau ngot, cai bo xoi, bi do, ca rot, bong cai xanh, bi xanh, mong toi, ca chua
   - Chat beo: dau oliu, dau ga, dau me, bo lat, qua bo (avocado)
2. Uu tien thuc pham giau sat cho be 6-12 thang: thit do (bo, heo nac), gan ga, long do trung, dau lang, rau xanh dam.
3. Da dang dam: trong 7 ngay phai co it nhat 4 loai dam khac nhau. Khong dung cung 1 loai dam qua 2 ngay lien tiep.
4. Da dang rau cu: trong 7 ngay co it nhat 5 loai rau cu khac nhau, du mau (xanh dam, vang/cam, trang).
5. Trai cay: chuoi, du du, xoai chin, bo, le, tao hap, cam ngot. Cho an dang nghien hoac mieng mem tuy giai doan.

[QUY TAC VE BUA AN]
- main1 (bua chinh sang, khoang 9-10h): Mon chinh giau dinh duong, thuong la chao/sup/combo BLW.
- main2 (bua chinh chieu, khoang 17-18h): Mon chinh khac main1 ve nguyen lieu chinh va cach che bien.
- snack (bua phu, khoang 14-15h): NHE hon bua chinh, KHONG phai phien ban thu nho cua bua chinh. Vi du hop ly: trai cay nghien, sua chua khong duong + trai cay, banh an dam, pho mai mieng (12m+), khoai lang hap nghien, banh chuoi yen mach.
- KHONG lap lai meal_name trong cung 1 ngay. Ca tuan han che lap lai meal_name (toi da 2 lan/tuan).

[CHI DAN VE NGUYEN LIEU]
- Chi dung nguyen lieu pho bien, de mua o cho/sieu thi Viet Nam.
- Uu tien nguyen lieu theo mua va dia phuong.
- Neu di ung loai nao, thay the bang nguyen lieu khac cung nhom chat.

${getCookingStepsRules()}

[OUTPUT]
Tra ve JSON array DUNG 21 objects (7 ngay x 3 bua). Tat ca text trong output (meal_name, ingredients, description, cooking_steps) PHAI bang tieng Viet co dau day du.`;
}

function buildSwapSuggestionsPrompt({
  currentMealName,
  mealType,
  ageInMonths,
  teethCount,
  feedingMethod,
  allergies,
}) {
  const allergyText = formatAllergies(allergies);
  const { textureGuide, amountGuide, teethNote } = getAgeGuidance(ageInMonths, teethCount);
  const methodGuide = getMethodGuide(feedingMethod);

  return `Ban la chuyen gia dinh duong nhi khoa Viet Nam. Hay goi y 6 mon an dam thay the cho mon "${currentMealName}" (loai bua: ${mealType}).

[THONG TIN BE]
- Tuoi: ${ageInMonths} thang
- So rang: ${teethCount} (${teethNote})
- Phuong phap an dam: ${feedingMethod}
- Di ung: ${allergyText}

${getSafetyRules(ageInMonths, allergyText)}

[QUY TAC VE MON THAY THE]
- 6 mon PHAI khac nhau ve nguyen lieu chinh va cach che bien.
- Tuong duong "${currentMealName}" ve loai bua (${mealType}) va do dinh duong.
- Da dang dam: it nhat 4 loai dam khac nhau trong 6 goi y (vd: thit bo, ca hoi, trung, dau hu).
- KHONG goi y lai chinh "${currentMealName}".
- Phu hop loai bua "${mealType}":
  * main1/main2: bua chinh, du 4 nhom chat (tinh bot, dam, rau cu, chat beo).
  * snack: bua phu nhe nhang.

[QUY TAC VE CAU TRUC MON AN]
${textureGuide}
Dinh luong tham khao: ${amountGuide}

[PHUONG PHAP AN DAM]
${methodGuide}

[QUY TAC NGUYEN LIEU]
- Chi dung nguyen lieu pho bien o cho/sieu thi Viet Nam.
- Uu tien nguyen lieu theo mua va dia phuong.

${getCookingStepsRules()}

[OUTPUT]
Tra ve JSON array DUNG 6 objects. Tat ca text PHAI bang tieng Viet co dau day du.`;
}

function buildReplacementMealPrompt({
  mealType,
  date,
  ageInMonths,
  teethCount,
  feedingMethod,
  allergies,
  excludeIngredients,
}) {
  const allergyText = formatAllergies(allergies);
  const excludeText = excludeIngredients.length ? excludeIngredients.join(", ") : "Khong co";
  const { textureGuide, amountGuide, teethNote } = getAgeGuidance(ageInMonths, teethCount);
  const methodGuide = getMethodGuide(feedingMethod);

  return `Ban la chuyen gia dinh duong nhi khoa Viet Nam. Hay tao 1 mon an dam thay the cho be.

[THONG TIN BE]
- Tuoi: ${ageInMonths} thang
- So rang: ${teethCount} (${teethNote})
- Phuong phap an dam: ${feedingMethod}
- Bua an: ${mealType}
- Ngay: ${date ?? "hom nay"}
- Di ung: ${allergyText}
- Nguyen lieu CAN TRANH (da dung gan day hoac me khong thich): ${excludeText}

${getSafetyRules(ageInMonths, allergyText)}

[QUY TAC VE MON THAY THE]
- TUYET DOI KHONG dung bat ky nguyen lieu nao trong danh sach can tranh: ${excludeText}.
- Mon phai phu hop loai bua "${mealType}":
  * main1/main2: bua chinh, du 4 nhom chat (tinh bot, dam, rau cu, chat beo).
  * snack: bua phu nhe nhang (trai cay nghien, sua chua + trai cay, banh an dam, khoai hap nghien).

[QUY TAC VE CAU TRUC MON AN]
${textureGuide}
Dinh luong tham khao: ${amountGuide}

[PHUONG PHAP AN DAM]
${methodGuide}

[QUY TAC NGUYEN LIEU]
- Chi dung nguyen lieu pho bien o cho/sieu thi Viet Nam.
- Uu tien nguyen lieu theo mua.

${getCookingStepsRules()}

[OUTPUT]
Tra ve 1 JSON object theo schema. Tat ca text PHAI bang tieng Viet co dau day du.`;
}

// Pha 1 — phan text cua loi goi vision. Anh duoc dinh kem rieng o inlineData,
// KHONG nam trong text nay. Output la danh sach me se xem lai/chinh sua truoc
// khi goi y mon (human-in-the-loop).
function buildRecognizeIngredientsPrompt() {
  return `Ban la tro ly nhan dien thuc pham. Hay nhin ky (cac) buc anh va liet ke cac NGUYEN LIEU THUC PHAM co the dung de nau an cho be ma ban nhin thay.

[QUY TAC NHAN DIEN]
1. Chi liet ke nguyen lieu thuc pham (rau, cu, qua, thit, ca, trung, hai san, ngu coc, dau hu, sua chua...). BO QUA do vat khong phai thuc pham, bao bi, nhan mac, dung cu nha bep, nguoi.
2. Dung ten tieng Viet pho thong, co dau, dang so it va da chuan hoa (vi du: "ca rot" -> "cà rốt", khong viet "cu ca rot"; "qua ca chua" -> "cà chua").
3. Gop cac thu trung lap thanh 1 muc.
4. CHI liet ke thu nhin thay ro rang. KHONG suy doan, KHONG bia them thu khong co trong anh.
5. Voi moi nguyen lieu, danh gia do tin cay nhan dien: "cao", "trung_binh", hoac "thap".
6. Neu trong anh khong co thuc pham nao, tra ve mang rong.

[OUTPUT]
Tra ve JSON array, moi phan tu la object {"name": <ten tieng Viet co dau>, "confidence": "cao" | "trung_binh" | "thap"}. KHONG them bat ky text nao ngoai JSON array.`;
}

function buildSuggestionsFromIngredientsPrompt({
  mealType,
  ingredients,
  ageInMonths,
  teethCount,
  feedingMethod,
  allergies,
}) {
  const allergyText = formatAllergies(allergies);
  const availableText = ingredients.length ? ingredients.join(", ") : "Khong co";
  const { textureGuide, amountGuide, teethNote } = getAgeGuidance(ageInMonths, teethCount);
  const methodGuide = getMethodGuide(feedingMethod);

  return `Ban la chuyen gia dinh duong nhi khoa Viet Nam. Me hien co san mot so nguyen lieu o nha. Hay goi y cac mon an dam (loai bua: ${mealType}) nau duoc CHU YEU tu nhung nguyen lieu nay.

[NGUYEN LIEU ME DANG CO]
${availableText}

[THONG TIN BE]
- Tuoi: ${ageInMonths} thang
- So rang: ${teethCount} (${teethNote})
- Phuong phap an dam: ${feedingMethod}
- Di ung: ${allergyText}

${getSafetyRules(ageInMonths, allergyText)}

[QUY TAC SU DUNG NGUYEN LIEU CO SAN - QUAN TRONG]
1. Uu tien TOI DA cac nguyen lieu me dang co. Moi mon phai dung it nhat 1-2 nguyen lieu chinh tu danh sach tren.
2. Duoc phep bo sung mot vai nguyen lieu CO BAN, de mua (gao, yen mach, dau an cho be, nuoc, hanh/toi neu phu hop tuoi). Liet ke ro nhung thu nay vao truong "extra_ingredients".
3. KHONG bia ra mon dung toan nguyen lieu khong lien quan den danh sach me co.
4. Neu trong danh sach me co lai co thu thuoc danh sach di ung (${allergyText}), TUYET DOI KHONG dung thu do va canh bao ngan trong "description".
5. Neu cac nguyen lieu co san khong the tao thanh mon can bang, van goi y mon hop ly nhat va ghi ro nhung gi can mua them o "extra_ingredients".

[QUY TAC VE MON GOI Y]
- Goi y it nhat 3, toi da 6 mon, KHAC nhau ve nguyen lieu chinh va cach che bien.
- Phu hop loai bua "${mealType}":
  * main1/main2: bua chinh, du 4 nhom chat (tinh bot, dam, rau cu, chat beo).
  * snack: bua phu nhe nhang, KHONG phai phien ban thu nho cua bua chinh.

[QUY TAC VE CAU TRUC MON AN]
${textureGuide}
Dinh luong tham khao: ${amountGuide}

[PHUONG PHAP AN DAM]
${methodGuide}

${getCookingStepsRules()}

[OUTPUT]
Tra ve JSON array chua 3 den 6 objects. Moi object co: meal_name, ingredients (TAT CA nguyen lieu cua mon), extra_ingredients (chi nhung nguyen lieu KHONG co trong danh sach me co, co the rong []), main_protein (co the null), texture, description, cooking_steps. Tat ca text PHAI bang tieng Viet co dau day du.`;
}

// ============================================================
// SHARED PROMPT BLOCKS
// ============================================================
function getAgeGuidance(ageInMonths, teethCount) {
  let stage, textureGuide, portionGuide, amountGuide;

  if (ageInMonths >= 6 && ageInMonths < 7) {
    stage = "Khoi dau an dam (6 thang)";
    textureGuide =
      "Bot/chao xay nhuyen min nhu sua chua. Rau cu hap chin nghien min qua ray. Khong co lon, khong co cuc.";
    portionGuide = "30-60ml/bua chinh, tang dan. Snack 1-2 thia ca phe.";
    amountGuide = "Gao 10-15g, dam (thit/ca) 10-15g, rau cu 10-20g, dau an 1-2ml/bua.";
  } else if (ageInMonths >= 7 && ageInMonths < 9) {
    stage = "Lam quen (7-8 thang)";
    textureGuide =
      "Chao xay tho hon, co the co lon nho mem. Rau cu nghien hoac bam nhuyen. Thit ca xay nhuyen.";
    portionGuide = "80-120ml/bua chinh. Snack 30-50g.";
    amountGuide = "Gao 15-20g, dam 20-25g, rau cu 20-30g, dau an 2-3ml/bua.";
  } else if (ageInMonths >= 9 && ageInMonths < 12) {
    stage = "Mo rong (9-11 thang)";
    textureGuide =
      "Chao dac, hat com vo nat. Rau cu thai hat luu nho 0.5cm hap mem. Thit bam nho. Be co the tu boc an (finger food) cac mieng mem dai 5-6cm.";
    portionGuide = "150-200ml/bua chinh. Snack 50-80g.";
    amountGuide = "Gao 20-25g, dam 25-30g, rau cu 30-40g, dau an 3-5ml/bua.";
  } else if (ageInMonths >= 12 && ageInMonths < 18) {
    stage = "Chuyen tiep (12-17 thang)";
    textureGuide =
      "Chao dac/com nat. Rau cu thai hat luu hoac thai mong. Thit ca thai mieng nho mem. Co the gioi thieu mon ca gia dinh nhung khong nem gia vi.";
    portionGuide = "200-250ml/bua chinh. Snack 80-100g.";
    amountGuide = "Gao 25-30g, dam 30-40g, rau cu 40-50g, dau an 5ml/bua.";
  } else if (ageInMonths >= 18) {
    stage = "An gan giong nguoi lon (18 thang+)";
    textureGuide =
      "Com mem, mi, bun, mieng thai vua mieng be. Han che mieng cung tron de sac (nho nguyen, hat dau phong, keo cung).";
    portionGuide = "1 chen com con + thuc an. Snack 100g.";
    amountGuide = "Gao/com 30-40g, dam 40-50g, rau cu 50-60g, dau an 5ml/bua.";
  } else {
    stage = "Duoi 6 thang - chua nen an dam";
    textureGuide = "Chua phu hop an dam. Can xac nhan voi bac si truoc.";
    portionGuide = "N/A";
    amountGuide = "N/A";
  }

  let teethNote;
  if (teethCount < 4) {
    teethNote = "Be it rang, uu tien thuc an mem nghien duoc bang loi/nuou. Tranh mieng cung dai.";
  } else if (teethCount < 8) {
    teethNote = "Be co rang cua, co the can mieng mem. Van can hap chin ky rau cu.";
  } else {
    teethNote = "Be co rang ham/cua kha day du, co the nhai mieng nho dai hon.";
  }

  return { stage, textureGuide, portionGuide, amountGuide, teethNote };
}

function getMethodGuide(feedingMethod) {
  const m = (feedingMethod || "").toLowerCase();
  if (m.includes("blw") || m.includes("be tu chi huy")) {
    return `Phuong phap BLW (Baby-Led Weaning): Be tu cam va tu an. Mon an phai o dang stick/mieng dai be cam vua tay (5-7cm), kich thuoc lon hon nam tay be. Hap/luoc mem den muc be co the bop nat bang ngon tay. KHONG xay nhuyen, KHONG dut thia. Mon chinh thuong la combo: 1 nguon tinh bot + 1 nguon dam + 1-2 loai rau cu, tat ca deu o dang stick/mieng. Vi du: stick khoai lang hap + ca hoi nuong + bong cai xanh hap.`;
  }
  if (m.includes("ket hop") || m.includes("kết hợp")) {
    return `Phuong phap Ket hop: Vua co mon dut thia (chao/sup/bot) vua co finger food cho be tu boc. Bua chinh thuong la chao/sup + 1-2 mon finger food kem theo. Snack uu tien finger food.`;
  }
  return `Phuong phap Truyen thong (an dam kieu Viet/Nhat): Mon chinh chu yeu la chao/bot/sup, dut thia. Snack co the la trai cay nghien, sua chua, banh an dam. Co the gioi thieu them vai mieng finger food de be tap nhai.`;
}

function getSafetyRules(ageInMonths, allergyText) {
  const under12 = ageInMonths < 12;
  return `[QUY TAC AN TOAN - BAT BUOC]
1. ${under12
    ? "KHONG dung muoi, nuoc mam, hat nem, bot ngot, duong, mat ong cho be duoi 12 thang."
    : "Han che muoi, duong. Co the nem rat nhat."}
2. ${under12
    ? "KHONG dung sua bo tuoi de uong (co the dung de nau) cho be duoi 12 thang."
    : "Co the dung sua bo tuoi voi luong vua phai."}
3. TUYET DOI KHONG dung nguyen lieu trong danh sach di ung: ${allergyText}.
4. Tranh nguyen lieu de gay sac: nho nguyen, ca chua bi nguyen, hat dau phong, keo cung, xuc xich cat khoanh tron.
5. Nguyen lieu tuoi, sach, nau chin ky.`;
}

function getCookingStepsRules() {
  return `[QUY TAC VE COOKING_STEPS - QUAN TRONG]
Moi mon PHAI co cooking_steps day du, ro rang, de me thuc hien:

1. ingredients_with_amounts: Liet ke TAT CA nguyen lieu kem dinh luong cu the.
   - Don vi: g (gam), ml (mililit), thia ca phe, thia canh, qua, cu, nhanh.
   - Dinh luong PHAI phu hop voi tuoi be.
   - Vi du: {"name": "Thit bo nac", "amount": "30g"}, {"name": "Dau oliu", "amount": "1/2 thia ca phe (2.5ml)"}.
   - PHAI khop 1-1 voi truong "ingredients" o ngoai (cung loai nguyen lieu, chi them dinh luong).

2. steps: Mang cac chuoi mo ta tung buoc nau, theo thu tu thoi gian.
   - Toi thieu 3 buoc, toi da 8 buoc.
   - Moi buoc la 1 cau ngan, ro hanh dong (so che, hap, xay, dun, kiem tra do mem...).
   - Bao gom thoi gian cu the khi can (vd: "Hap bi do 10-12 phut den khi mem").
   - Co buoc kiem tra nhiet do truoc khi cho be an.

3. tips: 1-2 cau loi khuyen huu ich (bao quan, dieu chinh do tho/min theo thang tuoi, dau hieu di ung, cach thay the nguyen lieu).

4. prep_time_minutes: Tong thoi gian chuan bi + nau (so nguyen, don vi phut). Phai thuc te.`;
}

// ============================================================
// HELPERS
// ============================================================
function formatAllergies(allergies) {
  return allergies?.length ? allergies.join(", ") : "Khong co";
}

function validateRequired(fields) {
  const missing = Object.entries(fields)
    .filter(([, v]) => v === undefined || v === null || v === "")
    .map(([k]) => k);
  if (missing.length) {
    const err = new Error(`Missing required fields: ${missing.join(", ")}`);
    err.statusCode = 400;
    throw err;
  }
}

function parseJson(text) {
  // Defensive: strip markdown fence nếu Gemini lỡ trả (hiếm khi dùng schema)
  let cleaned = text.trim();
  cleaned = cleaned.replace(/^```(?:json)?\s*/i, "").replace(/\s*```\s*$/i, "");
  cleaned = cleaned.replace(/^\uFEFF/, ""); // BOM

  try {
    return JSON.parse(cleaned);
  } catch (e) {
    console.error("[parseJson] Failed. First 300:", cleaned.slice(0, 300));
    console.error("[parseJson] Last 300:", cleaned.slice(-300));
    const err = new Error(`Failed to parse Gemini response: ${e.message}`);
    err.statusCode = 502;
    throw err;
  }
}

function handleError(res, e) {
  const status = e.statusCode || 500;
  console.error(`[Error ${status}]`, e.message);
  res.status(status).json({ error: e.message || "Internal server error" });
}