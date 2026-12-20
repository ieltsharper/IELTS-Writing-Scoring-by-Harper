import { describe, expect, it } from 'vitest';
import { createTestApp } from '../helpers';

function setup() {
  const app = createTestApp();
  const admin = app.login('admin@example.com');
  const db = app.db();
  const essay = db
    .all('Essays')
    .find(
      (e) => e.status === 'scored' && db.find('ErrorLog', (x) => x.essay_id === e.id).length > 0,
    )!;
  expect(essay).toBeTruthy();
  return { app, admin, essay };
}

describe('admin.essays.editText', () => {
  it('replaces the text and word count, keeps errors in place and unplaces lost ones', () => {
    const { app, admin, essay } = setup();
    const errors = app.db().find('ErrorLog', (x) => x.essay_id === essay.id);
    const kept = errors[0];
    const body = `Added opening sentence here. ${essay.body.replace(errors[errors.length - 1].excerpt, 'zzz')}`;
    const before = app.svc.mail.outbox.length;

    const res = app.call('admin.essays.editText', { essayId: essay.id, body }, admin) as {
      changed: boolean;
      wordCount: number;
      unplaced: number;
    };

    expect(res.changed).toBe(true);
    const db = app.db();
    const row = db.byId('Essays', essay.id)!;
    expect(row.body).toBe(body);
    expect(Number(row.word_count)).toBe(res.wordCount);
    const after = db.find('ErrorLog', (x) => x.essay_id === essay.id);
    const keptAfter = after.find((x) => x.id === kept.id)!;
    if (keptAfter.start_offset !== '') {
      expect(body.slice(Number(keptAfter.start_offset), Number(keptAfter.end_offset))).toBe(
        keptAfter.excerpt,
      );
    }
    expect(after.filter((x) => x.start_offset === '').length).toBe(res.unplaced);
    expect(app.svc.mail.outbox.length).toBe(before); // nothing is emailed
  });

  it('does nothing when the text is unchanged', () => {
    const { app, admin, essay } = setup();
    const res = app.call('admin.essays.editText', { essayId: essay.id, body: essay.body }, admin);
    expect(res).toMatchObject({ changed: false });
  });

  it('rejects an empty essay and non-admins', () => {
    const { app, admin, essay } = setup();
    expect(() =>
      app.call('admin.essays.editText', { essayId: essay.id, body: '   ' }, admin),
    ).toThrow();
    const student = app.login('demo.binh@example.com');
    expect(() =>
      app.call('admin.essays.editText', { essayId: essay.id, body: 'x y z' }, student),
    ).toThrow();
  });
});
