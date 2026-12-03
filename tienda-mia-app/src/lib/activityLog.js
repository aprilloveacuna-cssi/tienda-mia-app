import { supabase } from './supabaseClient'

// Writes one summary line to activity_log for a finished action (an import,
// a posted purchase, a saved count...). A daily Claude run reads these lines
// and suggests a ticket for AL's Daily Ticket Desk.
//
// It never throws and never blocks the screen: if the table is missing or the
// insert fails, the action the user just did still counts as done.
//
//   module   'Sales' | 'Purchases' | 'Purchase Lists' | 'Adjustments' | ...
//   action   short verb, e.g. 'sale_posted', 'purchase_posted'
//   summary  one readable line, e.g. 'Posted sale SALE-000123 for 2026-12-01'
//   refDate  the business date the action is about (YYYY-MM-DD), if any
//   details  small object with numbers/ids for grouping (optional)
export function logActivity(module, action, summary, { refDate = null, details = null } = {}) {
  try {
    supabase
      .from('activity_log')
      .insert({ module, action, summary, ref_date: refDate, details })
      .then(({ error }) => {
        if (error) console.warn('activity_log:', error.message)
      })
  } catch (err) {
    console.warn('activity_log:', err)
  }
}
