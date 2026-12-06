// ==UserScript==
// @name        IUBH Course Registration Enforcer
// @namespace   http://tampermonkey.net/
// @version     3.0
// @updateURL   https://raw.githubusercontent.com/sarumaj/iubh-tempermonkey-course-registration/main/iubh-course-registration-enforcer.js
// @downloadURL https://raw.githubusercontent.com/sarumaj/iubh-tempermonkey-course-registration/main/iubh-course-registration-enforcer.js
// @description Book or cancel courses through the CARE booking endpoint, with study programmes and modules discovered automatically.
// @author      Dawid Ciepiela
// @match       https://mycampus.iu.org/study-management/study-plan*
// @icon        https://www.google.com/s2/favicons?sz=64&domain=iu.org
// @grant       GM_xmlhttpRequest
// @grant       GM_getValue
// @grant       GM_setValue
// @grant       GM_registerMenuCommand
// @connect     care-fs.iu.org
// @noframes
// ==/UserScript==

(function () {
    'use strict';

    // myCampus is a single-page app: the study plan is usually reached by
    // client-side navigation, so the script matches the whole site and only
    // shows its panel on this route.
    const PANEL_ROUTE = '/study-management/study-plan';
    const PANEL_ID = 'iu-course-registration-panel';
    const REQUEST_TIMEOUT_MS = 30000;

    // CARE (care-fs.iu.org) is the booking backend behind the "Course
    // Booking" iframe. Its registration page embeds the student's booking
    // (= study programme enrolment) and a numeric page id; everything else
    // comes from JSON endpoints below /ajax/<pageId>/CourseInscriptionCurricular/.
    // GM_xmlhttpRequest sends the first-party CARE session cookie, so the
    // student must have opened Course Booking (or CARE) once in this browser.
    const CARE_PAGE = '/en/study/curricular-course-registration.php';
    const CONTROLLER = 'CourseInscriptionCurricular/DefaultController';
    const careHost = () => GM_getValue('host', 'care-fs.iu.org');

    class CareError extends Error {}

    function careRequest(method, path) {
        return new Promise((resolve, reject) => {
            GM_xmlhttpRequest({
                method,
                url: `https://${careHost()}${path}`,
                headers: { 'X-Requested-With': 'XMLHttpRequest', 'Accept': 'application/json, text/html' },
                data: method === 'POST' ? '{}' : undefined,
                timeout: REQUEST_TIMEOUT_MS,
                onload: (response) => {
                    if (response.status < 200 || response.status >= 300) {
                        return reject(new CareError(`CARE answered HTTP ${response.status}.`));
                    }
                    resolve(response.responseText || '');
                },
                onerror: () => reject(new CareError('Network error (CARE unreachable or blocked by Tampermonkey).')),
                ontimeout: () => reject(new CareError('CARE timed out.'))
            });
        });
    }

    // An expired session answers 200 with the login page instead of JSON.
    async function careJson(method, path) {
        const text = (await careRequest(method, path)).trim();
        try {
            return JSON.parse(text);
        } catch (e) {
            if (/<html|<!doctype|cloudLogin/i.test(text.slice(0, 2000))) {
                throw new CareError('Not logged in to CARE - open Course Booking once, then press Reload.');
            }
            throw new CareError(`Unexpected answer from CARE: ${text.replace(/\s+/g, ' ').slice(0, 120)}`);
        }
    }

    const endpoint = (programme, action, params) =>
        `/ajax/${programme.pageId}/${CONTROLLER}/${action}?${new URLSearchParams(params)}`;

    // Reads the booking that the CARE registration page was rendered for:
    //   new CurricularList({"id":"...","classId":...}, [...], ..., <pageId>, modalView)
    async function discoverCurrentProgramme() {
        const html = await careRequest('GET', CARE_PAGE);
        const match = html.match(/new CurricularList\(\s*(\{[^}]*\})[\s\S]*?,\s*(\d+)\s*,\s*modalView/);
        if (!match) {
            if (/cloudLogin/.test(html)) throw new CareError('Not logged in to CARE - open Course Booking once, then press Reload.');
            throw new CareError('Could not find the booking on the CARE registration page (layout changed?).');
        }
        const booking = JSON.parse(match[1]);
        return { bookingId: String(booking.id), pageId: match[2], label: `Study programme ${booking.id}` };
    }

    // Stored programmes: [{ bookingId, pageId, label }]. The one CARE shows by
    // default is discovered; further bookings are added from the menu.
    const getProgrammes = () => GM_getValue('programmes', []);
    const saveProgrammes = (list) => GM_setValue('programmes', list);

    async function ensureProgrammes() {
        const list = getProgrammes();
        const current = await discoverCurrentProgramme();
        const known = list.find(p => p.bookingId === current.bookingId);
        if (known) known.pageId = current.pageId;
        else list.push(current);
        // Manually added programmes share the page id of the discovered one.
        list.forEach(p => { if (!p.pageId) p.pageId = current.pageId; });
        saveProgrammes(list);
        return list;
    }

    // Builds the bookable items of one programme.
    // Curriculum tree: category -> module -> subject. A subject is offered
    // when a course with the same subjectId/subjectVersionId exists; the
    // course's lecture series is what gets booked, against the subject's
    // curriculum entry id. Tickets are the student's existing bookings.
    async function loadModules(programme) {
        const query = { bookingId: programme.bookingId };
        const [curriculum, courses, tickets, periods] = await Promise.all([
            careJson('GET', endpoint(programme, 'fetchCurriculumEntry', query)),
            careJson('GET', endpoint(programme, 'fetchCourses', query)),
            careJson('GET', endpoint(programme, 'fetchCourseTickets', query)),
            careJson('GET', endpoint(programme, 'fetchEnrolmentPeriods', query))
        ]);

        const coursesBySubject = new Map();
        Object.values(courses || {}).forEach(course => {
            const key = `${course.subjectId}/${course.subjectVersionId}`;
            if (!coursesBySubject.has(key)) coursesBySubject.set(key, []);
            coursesBySubject.get(key).push(course);
        });
        const activePeriodIds = (periods || []).filter(p => p.isActive).map(p => p.id);
        const ticketList = Array.isArray(tickets) ? tickets : [];

        const items = [];
        const visit = (node, category) => {
            if (node.type === 'subject') {
                const subjectCourses = coursesBySubject.get(`${node.subjectId}/${node.subjectVersionId}`) || [];
                const series = subjectCourses.flatMap(course => (course.lectureSeries || []).map(ls => ({ course, ls })));
                const base = { category, label: String(node.label).replace(/\s+/g, ' ').trim(), curriculumEntryId: node.id };
                if (!series.length) {
                    const ticket = ticketList.find(t => t.curriculumEntryId === node.id) || null;
                    items.push({ ...base, lectureSeriesId: null, enrolmentPeriodId: null, ticket });
                }
                series.forEach(({ course, ls }) => {
                    const coursePeriods = course.enrolmentPeriodIds || [];
                    const enrolmentPeriodId = coursePeriods.find(id => activePeriodIds.includes(id))
                        ?? coursePeriods[0] ?? activePeriodIds[0] ?? null;
                    const ticket = ticketList.find(t => t.courseId === course.id && t.lectureId === ls.id)
                        || ticketList.find(t => t.curriculumEntryId === node.id) || null;
                    const label = series.length > 1 ? `${base.label} - ${ls.name}` : base.label;
                    items.push({ ...base, label, lectureSeriesId: ls.id, enrolmentPeriodId, ticket });
                });
            }
            (node.children || []).forEach(child => visit(child, node.type === 'category' ? node.label : category));
        };
        ((curriculum && curriculum.curriculumEntries) || []).forEach(node => visit(node, node.label));
        return items;
    }

    async function bookItem(programme, item) {
        const response = await careJson('POST', endpoint(programme, 'BookCourse', {
            enrolmentPeriodId: item.enrolmentPeriodId,
            lectureSeriesId: item.lectureSeriesId,
            assignedSubjectIds: '',
            curriculumEntryId: item.curriculumEntryId,
            bookingId: programme.bookingId
        }));
        // CARE's own page treats anything but an object as a failed booking.
        if (response === null || typeof response !== 'object') throw new CareError('CARE rejected the booking.');
    }

    async function cancelItem(programme, item) {
        await careJson('POST', endpoint(programme, 'CancelBooking', {
            enrolmentPeriodId: item.ticket.enrolmentPeriodId,
            lectureSeriesId: item.ticket.lectureId,
            curriculumEntryId: item.ticket.curriculumEntryId,
            bookingId: programme.bookingId
        }));
    }

    // ---------------------------------------------------------------- panel

    function el(tag, style, props) {
        const node = document.createElement(tag);
        Object.assign(node.style, style || {});
        Object.assign(node, props || {});
        return node;
    }

    const SELECT_STYLE = {
        backgroundColor: '#2b2b3d', color: '#fff', border: '1px solid #3d3d55', borderRadius: '6px',
        padding: '6px 8px', font: 'inherit', maxWidth: '100%', minWidth: '0', flex: '1 1 auto'
    };
    const buttonStyle = (bgColor) => ({
        backgroundColor: bgColor, color: '#fff', border: 'none', borderRadius: '6px', padding: '7px 12px',
        cursor: 'pointer', fontWeight: '600', whiteSpace: 'nowrap', font: 'inherit'
    });

    function buildPanel() {
        const panel = el('div', {
            position: 'fixed', bottom: '20px', right: '20px', zIndex: '2147483647', width: '420px', maxWidth: 'calc(100vw - 40px)',
            display: 'flex', flexDirection: 'column', gap: '8px', backgroundColor: '#101019', color: '#fff',
            padding: '10px 14px', borderRadius: '10px', boxShadow: '0 4px 16px rgba(0,0,0,0.4)',
            fontFamily: 'Inter, -apple-system, BlinkMacSystemFont, sans-serif', fontSize: '13px'
        }, { id: PANEL_ID });

        const row = () => el('div', { display: 'flex', gap: '8px', alignItems: 'center' });
        const programmeSelect = el('select', SELECT_STYLE);
        const moduleSelect = el('select', SELECT_STYLE);
        const reloadBtn = el('button', buttonStyle('#2b2b3d'), { textContent: 'Reload' });
        const bookBtn = el('button', buttonStyle('#5757e5'), { textContent: 'Book' });
        const cancelBtn = el('button', buttonStyle('#cc2a1e'), { textContent: 'Cancel booking' });
        const status = el('div', { fontSize: '12px', color: '#dadae7', wordBreak: 'break-word', minHeight: '15px' });

        const topRow = row();
        topRow.append(programmeSelect, reloadBtn);
        const actionRow = row();
        actionRow.append(bookBtn, cancelBtn);
        panel.append(topRow, moduleSelect, actionRow, status);

        let programmes = [];
        let items = [];
        let busy = false;

        const setStatus = (text, color) => { status.textContent = text; status.style.color = color || '#dadae7'; };
        const currentProgramme = () => programmes.find(p => p.bookingId === programmeSelect.value);
        const currentItem = () => items[Number(moduleSelect.value)];

        function syncButtons() {
            const item = currentItem();
            const setEnabled = (btn, enabled) => {
                btn.disabled = !enabled;
                btn.style.opacity = enabled ? '1' : '0.45';
                btn.style.cursor = enabled ? 'pointer' : 'default';
            };
            setEnabled(bookBtn, !busy && Boolean(item) && !item.ticket && item.lectureSeriesId !== null);
            setEnabled(cancelBtn, !busy && Boolean(item) && Boolean(item.ticket));
            setEnabled(reloadBtn, !busy);
        }

        function renderModules(selectEntryId) {
            moduleSelect.textContent = '';
            const groups = new Map();
            items.forEach((item, index) => {
                if (!groups.has(item.category)) {
                    const group = document.createElement('optgroup');
                    group.label = item.category;
                    groups.set(item.category, group);
                    moduleSelect.appendChild(group);
                }
                const marker = item.ticket ? '✓ ' : (item.lectureSeriesId === null ? '– ' : '');
                const suffix = !item.ticket && item.lectureSeriesId === null ? ' (not offered)' : '';
                groups.get(item.category).appendChild(new Option(marker + item.label + suffix, String(index)));
            });
            const wanted = selectEntryId ?? GM_getValue('lastCurriculumEntryId', null);
            const index = items.findIndex(item => item.curriculumEntryId === wanted);
            if (index >= 0) moduleSelect.value = String(index);
            syncButtons();
        }

        async function run(label, task) {
            if (busy) return;
            busy = true;
            syncButtons();
            setStatus(label);
            try {
                await task();
            } catch (e) {
                console.error('[course-registration]', e);
                setStatus(e instanceof CareError ? e.message : `Unexpected error: ${e.message}`, '#ff8a80');
            } finally {
                busy = false;
                syncButtons();
            }
        }

        async function reloadModules(selectEntryId) {
            const programme = currentProgramme();
            if (!programme) return;
            items = await loadModules(programme);
            renderModules(selectEntryId);
            const booked = items.filter(item => item.ticket).length;
            setStatus(`${items.length} subjects found, ${booked} booked.`);
        }

        const reloadAll = () => run('Discovering study programmes...', async () => {
            programmes = await ensureProgrammes();
            programmeSelect.textContent = '';
            programmes.forEach(p => programmeSelect.appendChild(new Option(p.label, p.bookingId)));
            const last = GM_getValue('activeBookingId', '');
            if (programmes.some(p => p.bookingId === last)) programmeSelect.value = last;
            setStatus('Loading modules...');
            await reloadModules();
        });

        programmeSelect.addEventListener('change', () => {
            GM_setValue('activeBookingId', programmeSelect.value);
            run('Loading modules...', () => reloadModules());
        });
        moduleSelect.addEventListener('change', () => {
            const item = currentItem();
            if (item) GM_setValue('lastCurriculumEntryId', item.curriculumEntryId);
            syncButtons();
        });
        reloadBtn.addEventListener('click', reloadAll);

        // After each action the tickets are fetched again, so the result shown
        // is what CARE actually stored, not what the request claimed.
        bookBtn.addEventListener('click', () => {
            const item = currentItem();
            const programme = currentProgramme();
            if (!item || !programme) return;
            run(`Booking ${item.label}...`, async () => {
                await bookItem(programme, item);
                await reloadModules(item.curriculumEntryId);
                const now = items.find(i => i.curriculumEntryId === item.curriculumEntryId && i.lectureSeriesId === item.lectureSeriesId);
                if (now && now.ticket) setStatus(`Booked: ${item.label}`, '#7ee2a8');
                else setStatus(`CARE accepted the request, but no booking shows up for ${item.label}.`, '#ffd180');
            });
        });
        cancelBtn.addEventListener('click', () => {
            const item = currentItem();
            const programme = currentProgramme();
            if (!item || !item.ticket || !programme) return;
            const warning = item.ticket.isCancelable === false ? '\nCARE marks this booking as not cancelable.' : '';
            if (!confirm(`Cancel the booking for "${item.label}"?${warning}`)) return;
            run(`Cancelling ${item.label}...`, async () => {
                await cancelItem(programme, item);
                await reloadModules(item.curriculumEntryId);
                const now = items.find(i => i.curriculumEntryId === item.curriculumEntryId && i.lectureSeriesId === item.lectureSeriesId);
                if (now && !now.ticket) setStatus(`Cancelled: ${item.label}`, '#7ee2a8');
                else setStatus(`The booking for ${item.label} is still there.`, '#ffd180');
            });
        });

        syncButtons();
        reloadAll();
        return panel;
    }

    function syncPanel() {
        const onRoute = window.location.pathname.startsWith(PANEL_ROUTE);
        const existing = document.getElementById(PANEL_ID);
        if (onRoute && !existing && document.body) document.body.appendChild(buildPanel());
        if (!onRoute && existing) existing.remove();
    }

    function rebuildPanel() {
        document.getElementById(PANEL_ID)?.remove();
        syncPanel();
    }

    // ----------------------------------------------------------------- menu

    GM_registerMenuCommand('Add study programme (booking ID)', () => {
        const bookingId = (prompt('Booking ID of the study programme to add:') || '').trim();
        if (!bookingId) return;
        if (!/^\d+$/.test(bookingId)) return alert('A booking ID is a number.');
        const list = getProgrammes();
        if (list.some(p => p.bookingId === bookingId)) return alert('That programme is already in the list.');
        const label = (prompt('Name to show for it:', `Study programme ${bookingId}`) || '').trim() || `Study programme ${bookingId}`;
        list.push({ bookingId, pageId: '', label });
        saveProgrammes(list);
        GM_setValue('activeBookingId', bookingId);
        rebuildPanel();
    });
    GM_registerMenuCommand('Rename selected study programme', () => {
        const list = getProgrammes();
        const active = list.find(p => p.bookingId === GM_getValue('activeBookingId', '')) || list[0];
        if (!active) return alert('No study programme discovered yet.');
        const label = (prompt('New name:', active.label) || '').trim();
        if (!label) return;
        active.label = label;
        saveProgrammes(list);
        rebuildPanel();
    });
    GM_registerMenuCommand('Remove selected study programme', () => {
        const list = getProgrammes();
        const active = list.find(p => p.bookingId === GM_getValue('activeBookingId', '')) || list[0];
        if (!active || !confirm(`Remove "${active.label}" from the list? (The programme CARE shows by default is re-added on reload.)`)) return;
        saveProgrammes(list.filter(p => p !== active));
        rebuildPanel();
    });

    syncPanel();
    // No reliable navigation event for client-side routing in a userscript
    // sandbox; polling the path is cheap and survives framework re-renders.
    setInterval(syncPanel, 1000);
})();