import { describe, expect, it } from 'vitest';
import { createTestApp } from '../helpers';

function setup() {
  const app = createTestApp();
  const admin = app.login('admin@example.com');
  const db = app.db();
  const essay = db
    .all('Essays')
    .find(
      (e) =>
        e.status === 'scored' &&
        !e.parent_essay_id &&
        !db.findOne('Essays', (c) => c.parent_essay_id === e.id) &&
        !e.assignment_id,
    )!;
  expect(essay).toBeTruthy();
  const target = db.all('Users').find((u) => u.role !== 'admin' && u.id !== essay.student_id)!;
  return { app, admin, essay, target };
}

describe('admin.essays.changeStudent', () => {
  it('moves the essay and its errors to the other student and emails them', () => {
    const { app, admin, essay, target } = setup();
    const oldStudent = essay.student_id;
    const before = app.svc.mail.outbox.length;

    const res = app.call(
      'admin.essays.changeStudent',
      { essayId: essay.id, studentId: target.id, notify: true },
      admin,
    );

    expect(res).toMatchObject({ studentId: target.id, studentName: target.name, email: 'sent' });
    const db = app.db();
    expect(db.byId('Essays', essay.id)!.student_id).toBe(target.id);
    for (const row of db.find('ErrorLog', (x) => x.essay_id === essay.id)) {
      expect(row.student_id).toBe(target.id);
    }
    expect(oldStudent).not.toBe(target.id);
    const sent = app.svc.mail.outbox.slice(before);
    expect(sent.at(-1)?.to).toBe(target.email);

    // The detail page now shows the new student.
    expect(app.call('admin.essay', { id: essay.id }, admin).student.id).toBe(target.id);
  });

  it('does not email when notify is off, and can move back later', () => {
    const { app, admin, essay, target } = setup();
    const oldStudent = essay.student_id;
    const before = app.svc.mail.outbox.length;
    const res = app.call(
      'admin.essays.changeStudent',
      { essayId: essay.id, studentId: target.id },
      admin,
    );
    expect(res.email).toBe('none');
    expect(app.svc.mail.outbox.length).toBe(before);
    app.call('admin.essays.changeStudent', { essayId: essay.id, studentId: oldStudent }, admin);
    expect(app.db().byId('Essays', essay.id)!.student_id).toBe(oldStudent);
  });

  it('is admin only and refuses the same student, admins and rewrites', () => {
    const { app, admin, essay, target } = setup();
    const student = app.login('demo.an@example.com');
    expect(() =>
      app.call('admin.essays.changeStudent', { essayId: essay.id, studentId: target.id }, student),
    ).toThrow(/forbidden/);
    expect(() =>
      app.call(
        'admin.essays.changeStudent',
        { essayId: essay.id, studentId: essay.student_id },
        admin,
      ),
    ).toThrow(/already belongs/);
    const adminUser = app
      .db()
      .all('Users')
      .find((u) => u.role === 'admin')!;
    expect(() =>
      app.call('admin.essays.changeStudent', { essayId: essay.id, studentId: adminUser.id }, admin),
    ).toThrow(/not.found/i);

    const db = app.db();
    db.insert('Essays', {
      ...essay,
      id: 'rewrite-x',
      parent_essay_id: essay.id,
      drive_folder_id: '',
    });
    expect(() =>
      app.call('admin.essays.changeStudent', { essayId: essay.id, studentId: target.id }, admin),
    ).toThrow(/rewrite/i);
  });
});
