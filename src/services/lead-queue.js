const { pool } = require('../config/database');

// The webhook and the LinkedIn recovery scan share this durable admission step.
async function enqueueLead({ leadUrn, formUrn, leadType, leadAction, occurredAt }, db = pool) {
  const eventId = `${leadUrn}_${occurredAt}`;
  try {
    await db.execute(
      `INSERT INTO linkedin_leads
        (event_id, linkedin_lead_id, lead_gen_form, lead_type, lead_action, status)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [eventId, leadUrn, formUrn, leadType, leadAction, leadAction === 'CREATED' ? 'PENDING' : 'IGNORED']
    );
    return true;
  } catch (error) {
    if (error.code !== 'ER_DUP_ENTRY') throw error;
    const [rows] = await db.execute('SELECT event_id FROM linkedin_leads WHERE event_id = ?', [eventId]);
    if (!rows.some((row) => row.event_id === eventId)) throw error;
    return false;
  }
}

module.exports = { enqueueLead };
