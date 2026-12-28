// User-prompt builders ported 1:1 from src/divination/*.py (FastAPI backend).
// Eight-char (四柱) computation uses lunar-javascript, the JS counterpart of lunar_python.
import { Solar } from 'lunar-javascript';
import { SYSTEM_PROMPTS } from './prompts.js';

export class HttpError extends Error {
  constructor(status, detail) {
    super(detail);
    this.status = status;
    this.detail = detail;
  }
}

const s = (v) => (typeof v === 'string' ? v : '');
const promptOf = (body) => s(body.prompt);

function parseBirthday(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(s(value).trim());
  if (!m) throw new HttpError(400, '生日格式错误');
  const [, y, mo, d, h, mi, sec] = m.map(Number);
  const dt = new Date(Date.UTC(y, mo - 1, d, h, mi, sec));
  if (
    dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d ||
    dt.getUTCHours() !== h || dt.getUTCMinutes() !== mi || dt.getUTCSeconds() !== sec
  ) throw new HttpError(400, '生日格式错误');
  return { year: y, month: mo, day: d, hour: h, minute: mi, second: sec };
}

function eightChar(b) {
  const ec = Solar.fromYmdHms(b.year, b.month, b.day, b.hour, b.minute, b.second)
    .getLunar().getEightChar();
  return { year: ec.getYear(), month: ec.getMonth(), day: ec.getDay(), time: ec.getTime() };
}

function checkPromptLen(body, max = 200) {
  if (promptOf(body).length > max) throw new HttpError(400, 'Prompt too long');
}

const BUILDERS = {
  tarot(body) {
    checkPromptLen(body);
    const tarot = body.tarot;
    if (tarot && Array.isArray(tarot.cards) && tarot.cards.length) {
      if (tarot.cards.length > 12) throw new HttpError(400, 'Too many tarot cards');
      const lines = [
        `占卜问题：${promptOf(body)}`,
        `使用牌阵：${s(tarot.spread_name)}（共 ${tarot.cards.length} 张）`,
        '已抽出的真实牌面：',
      ];
      tarot.cards.forEach((card, i) => {
        const eng = card.english_name ? ` (${card.english_name})` : '';
        const kw = card.keywords ? ` — 意象：${card.keywords}` : '';
        lines.push(`${i + 1}. 【${s(card.position)}】${s(card.name)}${eng} · ${s(card.orientation)}${kw}`);
      });
      lines.push('\n请严格基于以上牌面与牌位关系进行深度解读。');
      return [lines.join('\n'), SYSTEM_PROMPTS.tarot];
    }
    return [promptOf(body), SYSTEM_PROMPTS.tarot_legacy];
  },

  birthday(body) {
    const b = parseBirthday(body.birthday);
    const ec = eightChar(b);
    const prompt =
      `我的公历生日是${b.year}年${b.month}月${b.day}日${b.hour}时${b.minute}分${b.second}秒，` +
      `已经排好的八字命盘（四柱）是：年柱${ec.year}、月柱${ec.month}、日柱${ec.day}、时柱${ec.time}。` +
      '请基于这个命盘解读，不要重新推算。';
    return [prompt, SYSTEM_PROMPTS.birthday];
  },

  name(body) {
    const name = promptOf(body).trim();
    if (name.length > 10 || name.length < 1) throw new HttpError(400, '姓名长度错误');
    if (body.birthday) {
      const b = parseBirthday(body.birthday);
      const ec = eightChar(b);
      const prompt =
        `请为姓名「${name}」进行三才五格测算与综合评分。\n` +
        `公历出生时间：${b.year}年${b.month}月${b.day}日${b.hour}时${b.minute}分；` +
        `已排好的八字四柱：年柱${ec.year}、月柱${ec.month}、日柱${ec.day}、时柱${ec.time}。` +
        '请结合三才五格与该八字五行给出 0–100 综合评分与详细解读。';
      return [prompt, SYSTEM_PROMPTS.name];
    }
    return [`请为姓名「${name}」进行三才五格测算、音形义分析与 0–100 综合评分。`, SYSTEM_PROMPTS.name];
  },

  new_name(body) {
    const nn = body.new_name;
    if (!nn || !nn.surname || !nn.birthday || !nn.sex || s(nn.new_name_prompt).length > 20) {
      throw new HttpError(400, '起名参数错误');
    }
    const b = parseBirthday(nn.birthday);
    const ec = eightChar(b);
    let prompt =
      `姓氏是${nn.surname},性别是${nn.sex},` +
      `生日是${b.year}年${b.month}月${b.day}日${b.hour}时${b.minute}分${b.second}秒，` +
      `已经排好的八字命盘（四柱）是：年柱${ec.year}、月柱${ec.month}、日柱${ec.day}、时柱${ec.time}。`;
    if (nn.new_name_prompt) prompt += `,我的要求是: ${nn.new_name_prompt}`;
    return [prompt, SYSTEM_PROMPTS.new_name];
  },

  dream(body) {
    checkPromptLen(body, 40);
    return [`我的梦境是: ${promptOf(body)}`, SYSTEM_PROMPTS.dream];
  },

  plum_flower(body) {
    if (!body.plum_flower) throw new HttpError(400, 'No plum_flower');
    return [
      `我选择的数字是: ${body.plum_flower.num1} 和 ${body.plum_flower.num2}`,
      SYSTEM_PROMPTS.plum_flower,
    ];
  },

  fate(body) {
    const fate = body.fate;
    if (!fate) throw new HttpError(400, 'Fate is required');
    if (s(fate.name1).length > 40 || s(fate.name2).length > 40) {
      throw new HttpError(400, 'Prompt too long');
    }
    return [`${s(fate.name1)}, ${s(fate.name2)}`, SYSTEM_PROMPTS.fate];
  },

  ziwei(body) {
    const ziwei = body.ziwei;
    if (ziwei && ziwei.chart_summary) {
      const focusLine = ziwei.focus ? `\n用户重点关注的问题/方向：${ziwei.focus}` : '';
      return [
        `以下是已经精准排好的紫微斗数命盘，请直接基于此星盘进行深度解读：\n\n${ziwei.chart_summary}${focusLine}`,
        SYSTEM_PROMPTS.ziwei,
      ];
    }
    const b = parseBirthday((ziwei && ziwei.birthday) || body.birthday || promptOf(body));
    const ec = eightChar(b);
    const sex = ziwei ? s(ziwei.sex) : '未知';
    const focus = ziwei && ziwei.focus ? ziwei.focus : '综合命盘解析';
    const prompt =
      `性别：${sex}；公历出生时间：${b.year}年${b.month}月${b.day}日${b.hour}时${b.minute}分；` +
      `四柱：${ec.year} ${ec.month} ${ec.day} ${ec.time}。\n` +
      `请按紫微斗数命理思路，围绕「${focus}」给出结构化解读与建议。`;
    return [prompt, SYSTEM_PROMPTS.ziwei];
  },

  shaozi(body) {
    const shaozi = body.shaozi;
    if (shaozi && shaozi.code_summary) {
      return [
        `以下是已经按《邵子神数》河洛干支起数法计算好的八字密码与前后天命卦，请直接基于此结果深度解读：\n\n${shaozi.code_summary}`,
        SYSTEM_PROMPTS.shaozi,
      ];
    }
    const b = parseBirthday((shaozi && shaozi.birthday) || body.birthday || promptOf(body));
    const ec = eightChar(b);
    const sex = shaozi ? s(shaozi.sex) : '未知';
    const prompt =
      `性别：${sex}；公历出生时间：${b.year}年${b.month}月${b.day}日${b.hour}时${b.minute}分；` +
      `四柱：${ec.year} ${ec.month} ${ec.day} ${ec.time}。\n` +
      '请按《邵子神数》与《河洛理数》体系推演前后天命卦、卦数密码并给出解读。';
    return [prompt, SYSTEM_PROMPTS.shaozi_fallback];
  },

  liuyao(body) {
    checkPromptLen(body);
    const liuyao = body.liuyao;
    if (!liuyao || !s(liuyao.hexagram_summary).trim()) throw new HttpError(400, '缺少六爻卦盘数据');
    const question = (s(liuyao.question) || promptOf(body) || '综合运势').trim();
    return [
      `占问事项：${question}\n\n以下是已经精准装好的六爻卦盘，请直接据此断卦：\n\n${s(liuyao.hexagram_summary).trim()}`,
      SYSTEM_PROMPTS.liuyao,
    ];
  },

  runes(body) {
    checkPromptLen(body);
    const runes = body.runes;
    if (!runes || !Array.isArray(runes.stones) || !runes.stones.length) {
      throw new HttpError(400, '缺少卢恩符文数据');
    }
    if (runes.stones.length > 9) throw new HttpError(400, 'Too many rune stones');
    const lines = [
      `占卜问题：${promptOf(body)}`,
      `符文阵型：${s(runes.spread_name)}（共 ${runes.stones.length} 枚）`,
      '已抽出的真实符文石：',
    ];
    runes.stones.forEach((stone, i) => {
      const meaning = stone.meaning ? ` — 核心意象：${stone.meaning}` : '';
      lines.push(
        `${i + 1}. 【${s(stone.position)}】${s(stone.symbol)} ${s(stone.name)}（${s(stone.chinese_name)}）· ${s(stone.orientation)}${meaning}`,
      );
    });
    lines.push('\n请严格依据以上符文与阵型位置进行深度神谕解读。');
    return [lines.join('\n'), SYSTEM_PROMPTS.runes];
  },

  xiaoliuren(body) {
    checkPromptLen(body);
    const xlr = body.xiaoliuren;
    if (!xlr || !s(xlr.summary).trim()) throw new HttpError(400, '缺少小六壬排课数据');
    const question = (s(xlr.question) || promptOf(body) || '当下运势与所问之事').trim();
    return [
      `占问事项：${question}\n起课方式：${s(xlr.method)}\n\n以下是已经精确推算的小六壬三宫排课结果，请直接据此速断：\n\n${s(xlr.summary).trim()}`,
      SYSTEM_PROMPTS.xiaoliuren,
    ];
  },

  guanyin(body) {
    checkPromptLen(body);
    const gy = body.guanyin;
    if (!gy || !s(gy.poem).trim()) throw new HttpError(400, '缺少观音灵签签文数据');
    const question = (s(gy.question) || promptOf(body) || '近期综合运势').trim();
    const jiaobei = gy.jiaobei_status ? `\n掷筊结果：${gy.jiaobei_status}` : '';
    return [
      `所求事项：${question}\n抽得灵签：第 ${gy.lot_number} 签 · ${s(gy.lot_level)} · ${s(gy.lot_title)}${jiaobei}\n签诗原文：\n${s(gy.poem).trim()}\n\n请结合所求事项为我详细解签。`,
      SYSTEM_PROMPTS.guanyin,
    ];
  },

  numerology(body) {
    checkPromptLen(body);
    const num = body.numerology;
    if (!num || !s(num.chart_summary).trim()) throw new HttpError(400, '缺少生命灵数计算数据');
    const focusLine = s(num.focus).trim() ? `\n用户重点关注方向：${s(num.focus).trim()}` : '';
    return [
      `以下是已经精确计算好的毕达哥拉斯生命灵数九宫盘，请直接据此进行深度解读：\n\n${s(num.chart_summary).trim()}${focusLine}`,
      SYSTEM_PROMPTS.numerology,
    ];
  },

  lenormand(body) {
    checkPromptLen(body);
    const lenormand = body.lenormand;
    if (!lenormand || !Array.isArray(lenormand.cards) || !lenormand.cards.length) {
      throw new HttpError(400, '缺少雷诺曼牌面数据');
    }
    if (lenormand.cards.length > 9) throw new HttpError(400, 'Too many lenormand cards');
    const lines = [
      `占卜问题：${promptOf(body)}`,
      `使用牌阵：${s(lenormand.spread_name)}（共 ${lenormand.cards.length} 张）`,
      '已抽出的真实雷诺曼牌面：',
    ];
    lenormand.cards.forEach((card, i) => {
      const eng = card.english_name ? ` (${card.english_name})` : '';
      const pol = card.polarity ? ` · ${card.polarity}` : '';
      const kw = card.keywords ? ` — 关键词：${card.keywords}` : '';
      lines.push(`${i + 1}. 【${s(card.position)}】#${card.number} ${s(card.name)}${eng}${pol}${kw}`);
    });
    lines.push('\n请严格依据以上雷诺曼牌面组合连读，给出清晰务实的事件解读。');
    return [lines.join('\n'), SYSTEM_PROMPTS.lenormand];
  },

  astrology(body) {
    checkPromptLen(body);
    const astro = body.astrology;
    if (!astro || !s(astro.chart_summary).trim()) throw new HttpError(400, '缺少本命星盘排盘数据');
    const focusLine = s(astro.focus).trim() ? `\n用户重点关注方向：${s(astro.focus).trim()}` : '';
    return [
      `以下是已经精确计算好的西方本命星盘，请直接基于此星盘进行深度解盘：\n\n${s(astro.chart_summary).trim()}${focusLine}`,
      SYSTEM_PROMPTS.astrology,
    ];
  },

  almanac(body) {
    checkPromptLen(body);
    const al = body.almanac;
    if (!al || !s(al.summary).trim()) throw new HttpError(400, '缺少黄历择吉数据');
    const scene = s(al.scene).trim() || '综合日常行事';
    return [
      `择吉场景/事项：${scene}\n所选日期：${s(al.date)}\n\n以下是精确排算的黄历数据，请据此给出择吉解读与建议：\n\n${s(al.summary).trim()}`,
      SYSTEM_PROMPTS.almanac,
    ];
  },

  synastry(body) {
    checkPromptLen(body);
    const syn = body.synastry;
    if (!syn || !s(syn.summary).trim()) throw new HttpError(400, '缺少双人合盘数据');
    const relation = s(syn.relation).trim() || '感情与亲密关系';
    return [
      `关系类型/关注点：${relation}\n\n以下是精确计算好的双方星盘比较数据，请直接据此进行深度合盘解读：\n\n${s(syn.summary).trim()}`,
      SYSTEM_PROMPTS.synastry,
    ];
  },

  cezi(body) {
    checkPromptLen(body);
    const cz = body.cezi;
    if (!cz || !s(cz.character).trim()) throw new HttpError(400, '请输入一个要测算的汉字');
    const char = [...s(cz.character).trim()][0];
    if (!/^\p{Script=Han}$/u.test(char)) throw new HttpError(400, '请输入一个有效的汉字');
    const question = (s(cz.question) || promptOf(body) || '近期综合运势').trim();
    return [`所测之字：「${char}」\n所问之事：${question}\n\n请依传统测字之法为我拆字解象。`, SYSTEM_PROMPTS.cezi];
  },

  astro_dice(body) {
    const dice = body.astro_dice;
    if (!dice) throw new HttpError(400, '请先投掷占星骰子');
    const question = (s(dice.question) || promptOf(body)).trim() || '近期最需要留意的契机与指引';
    return [
      `我的问题是：${question}\n\n本次真实投掷出的占星骰子组合如下：\n${s(dice.summary)}\n\n请结合我的问题与这组行星、星座、宫位骰象，为我做出清晰透彻的占星骰子解读。`,
      SYSTEM_PROMPTS.astro_dice,
    ];
  },

  maya(body) {
    const maya = body.maya;
    if (!maya) throw new HttpError(400, '请提供出生日期以排算玛雅历');
    const focus = (s(maya.focus) || promptOf(body)).trim() || '天赋使命、事业方向与人际能量';
    return [
      `以下是我的玛雅卓尔金历排盘数据：\n${s(maya.summary)}\n\n我希望重点了解：${focus}\n\n请据此为我完整解读我的玛雅 Kin 能量图腾与人生调频指南。`,
      SYSTEM_PROMPTS.maya,
    ];
  },

  qimen(body) {
    const qimen = body.qimen;
    if (!qimen) throw new HttpError(400, '请先起奇门遁甲局');
    const question = (s(qimen.question) || promptOf(body)).trim() || '问当下大势、关键机遇与趋吉避凶方位';
    return [
      `所测之事：${question}\n\n以下是精确排布的时家转盘奇门遁甲局：\n${s(qimen.summary)}\n\n请结合我所测之事与这份奇门九宫排盘，为我做出详尽透彻的断局与运筹建议。`,
      SYSTEM_PROMPTS.qimen,
    ];
  },

  fusion(body) {
    const fusion = body.fusion;
    if (!fusion) throw new HttpError(400, '请提供生辰信息以生成东西方双盘合参');
    const focus = (s(fusion.focus) || promptOf(body)).trim() || '核心天赋、事业财运与人生策略';
    return [
      `以下是我的东西方多体系综合命盘数据：\n${s(fusion.summary)}\n\n我希望重点交叉印证：${focus}\n\n请为我进行东西方合参深度解读。`,
      SYSTEM_PROMPTS.fusion,
    ];
  },

  fengshui(body) {
    const fs = body.fengshui;
    if (!fs) throw new HttpError(400, '请先排布八宅风水方位图');
    const question = (s(fs.question) || promptOf(body)).trim() || '提升整体运势、财位与工作效率';
    return [
      `以下是我的八宅风水命卦与空间坐向排盘：\n${s(fs.summary)}\n\n我希望重点优化：${question}\n\n请结合这份八方位吉凶图，为我提供清晰实用的空间布局建议。`,
      SYSTEM_PROMPTS.fengshui,
    ];
  },

  oracle_book(body) {
    const ob = body.oracle_book;
    if (!ob) throw new HttpError(400, '请先翻开一页答案之书');
    const question = (s(ob.question) || promptOf(body)).trim() || '当下最需要听见的一句指引';
    return [
      `我心中默念的问题是：${question}\n\n我翻开的答案之书神谕如下：\n${s(ob.summary)}\n\n请结合我的问题，为我深度解读这页神谕的启示。`,
      SYSTEM_PROMPTS.oracle_book,
    ];
  },

  human_design(body) {
    const hd = body.human_design;
    if (!hd) throw new HttpError(400, '请提供生辰信息以生成人类图');
    const focus = (s(hd.focus) || promptOf(body)).trim() || '能量类型策略、内在权威与核心天赋';
    return [
      `以下是我的精准人类图排盘数据：\n${s(hd.summary)}\n\n我希望重点解读：${focus}\n\n请为我生成详尽透彻的人类图使用说明书与去制约建议。`,
      SYSTEM_PROMPTS.human_design,
    ];
  },
};

export const DIVINATION_TYPES = Object.keys(BUILDERS);

export function buildPrompt(body) {
  const builder = BUILDERS[body.prompt_type];
  if (!builder) {
    throw new HttpError(400, `No prompt type ${body.prompt_type} not supported`);
  }
  return builder(body);
}
