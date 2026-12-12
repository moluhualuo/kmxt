import { AppError } from '../../core/app-error.js';

function parsePayload(value) { return typeof value === 'string' ? JSON.parse(value) : value; }

// Author: 花落 / MIT. Client announcements must not load unrelated license/session tables.
export class MysqlAnnouncementRepository {
  constructor(database) { this.database = database; }

  async publicSnapshot(appId) {
    // One statement gives the signing key, monotonic sequence and announcements the same snapshot.
    const [rows] = await this.database.execute(`
      SELECT a.payload AS application_payload, a.status AS application_status,
        m.id AS merchant_id, m.status AS merchant_status, n.payload AS announcement_payload
      FROM applications a
      LEFT JOIN merchants m ON m.id = a.merchant_id
      LEFT JOIN announcements n ON n.app_id = a.id AND n.status = 'published'
      WHERE a.id = ?
    `, [appId]);
    const first = rows[0];
    if (!first) throw new AppError('APPLICATION_NOT_FOUND', 'Application was not found', 404);
    if (first.application_status !== 'active') throw new AppError('APPLICATION_DISABLED', 'Application is disabled', 403);
    if (!first.merchant_id) throw new AppError('MERCHANT_NOT_FOUND', 'Merchant was not found', 404);
    if (first.merchant_status !== 'active') throw new AppError('MERCHANT_DISABLED', 'Merchant is disabled', 403);
    return {
      application: parsePayload(first.application_payload),
      announcements: rows
        .filter((row) => row.announcement_payload != null)
        .map((row) => parsePayload(row.announcement_payload)),
    };
  }

  async publishedForApplication(appId) {
    const [rows] = await this.database.execute(
      "SELECT payload FROM announcements WHERE app_id = ? AND status = 'published'",
      [appId],
    );
    return rows.map((row) => parsePayload(row.payload));
  }
}
