export const STATES=['queued','preparing','implementing','validating','ready_for_review','failed','cancelled','blocked'];
export const ACTIVE_STATES=['preparing','implementing','validating'];
export const TERMINAL_STATES=['ready_for_review','failed','cancelled'];
export const NOTIFY_STATES=['ready_for_review','failed','blocked'];
const TRANSITIONS={
 queued:['preparing','cancelled'],
 preparing:['implementing','failed','cancelled','blocked'],
 implementing:['validating','failed','cancelled','blocked'],
 validating:['ready_for_review','failed','cancelled','blocked'],
 blocked:['cancelled'],
 ready_for_review:[],failed:[],cancelled:[]
};
export const canTransition=(from,to)=>Boolean(TRANSITIONS[from]?.includes(to));
export function assertTransition(from,to){if(!canTransition(from,to))throw Object.assign(Error(`Invalid job transition ${from} -> ${to}`),{code:'invalid_transition'})}
