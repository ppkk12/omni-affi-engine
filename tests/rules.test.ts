import { describe, expect, it } from 'vitest';
import { hashtags, instagramCaption, youtubeMeta } from '../src/generator/caption.ts';
import { lintContent, lintText, numberClaims, scoreOf } from '../src/generator/rules.ts';
import { offerOf, sample, testConfig } from './helpers.ts';

const ai = offerOf('ai-minutes-sample');
const beauty = offerOf('beauty-allinone-sample');
const codes = (text: string, offer = ai, pharma = false) => lintText('x', text, offer, null, pharma).map((i) => i.code);

describe('検閲ルール', () => {
  it('見本の投稿は満点で通る', () => {
    expect(lintContent(sample('ai'), ai, null, false)).toEqual([]);
    expect(lintContent(sample('gadget'), offerOf('gadget-charger-sample'), null, false)).toEqual([]);
  });

  it.each(['いかがでしたか？', '手軽さが魅力です', 'ぜひチェックしてみてください', '革新的なツール'])('AI定型文「%s」は1つで不合格点になる', (t) => {
    const issues = lintText('x', t, ai, null, false);
    expect(issues.map((i) => i.code)).toContain('ai_cliche');
    expect(scoreOf(issues)).toBeLessThan(85);
  });

  it.each(['絶対に損しない', '必ず痩せる', '業界No.1', '最安で買える', '100％満足', '誰でも簡単に稼げる'])('景表法NG「%s」は必須修正', (t) => {
    expect(lintText('x', t, ai, null, false).some((i) => i.code === 'exaggeration' && i.block)).toBe(true);
  });

  it.each(['シミが消える', 'ニキビを予防', '肌質改善', '効果が出る', '皮膚科医が推奨', '若返る肌'])('薬機法NG「%s」は美容で必須修正', (t) => {
    expect(codes(t, beauty, true)).toContain('pharma_law');
  });

  it('裏付けのない体験談を止め、メモがあれば許す', () => {
    expect(codes('1週間使ってみた結果')).toContain('fake_experience');
    expect(codes('使ってみた感想', offerOf('ai-minutes-sample', { experienceNotes: ['会議で使った'] }))).not.toContain('fake_experience');
  });

  it('facts にない数値だけを止める', () => {
    expect(codes('月額1,480円で使える')).toEqual([]);
    expect(codes('月額１４８０円で使える')).toEqual([]);
    expect(codes('月5,000円浮く')).toContain('unsupported_claim');
    expect(codes('作業時間を80%削減')).toContain('unsupported_claim');
    // 1480円 の一部である 480円 を正しい数値と誤認しない
    expect(codes('たった480円')).toContain('unsupported_claim');
  });

  it('改行や表記ゆれをまたいで数値を読む', () => {
    expect(numberClaims('4,980\n円 / 3ヶ月 / ３か月')).toEqual(['4980円', '3か月', '3か月']);
  });

  it('長さの違反を検出する', () => {
    const c = sample('ai');
    c.carousel.slides[1]!.items = ['とても長い説明をここに入れて四十字を超えさせる', 'さらに長い説明をもうひとつ入れておく'];
    c.video.scenes.pop();
    const found = lintContent(c, ai, null, false).filter((i) => i.block).map((i) => i.code);
    expect(found).toEqual(expect.arrayContaining(['too_long', 'duration']));
  });
});

describe('キャプション', () => {
  const c = sample('ai');
  it('PR表記は先頭とタグの両方に必ず入り、タグ数は上限内', () => {
    const text = instagramCaption(testConfig(), c, ai);
    expect(text.startsWith('【PR】')).toBe(true);
    expect(text.match(/#\S+/g)).toHaveLength(5);
    expect(text.match(/#\S+/g)![0]).toBe('#PR');
    expect(text).toContain('プロフィールのリンク【01】');
  });
  it('LLMが付けたPRタグや#を二重にしない', () => expect(hashtags(['#PR', '＃会議', '会議', 'AI ツール'], 5)).toEqual(['#PR', '#会議', '#AIツール']));
  it('長文でも2200字以内で、末尾の広告表記が残る', () => {
    const text = instagramCaption(testConfig(), { ...c, caption: 'あ'.repeat(5000) }, ai);
    expect([...text].length).toBeLessThanOrEqual(2200);
    expect(text).toContain('#PR');
  });
  it('YouTubeのタイトルは100字以内で #Shorts と広告リンクを含む', () => {
    const m = youtubeMeta({ ...c, video: { ...c.video, title: '<長い>'.repeat(60) } }, ai);
    expect([...m.title].length).toBeLessThanOrEqual(100);
    expect(m.title).toMatch(/#Shorts #PR$/);
    expect(m.title + m.description).not.toMatch(/[<>]/);
    expect(m.description).toContain(ai.affiliateUrl);
  });
});
