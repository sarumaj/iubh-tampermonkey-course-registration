# iubh-tampermonkey-course-registration

Two [Tampermonkey](https://www.tampermonkey.net/) userscripts for IU myCampus (`mycampus.iu.org`):

| Script | What it does |
| --- | --- |
| [`iubh-course-registration-enforcer.js`](iubh-course-registration-enforcer.js) | Books and cancels courses directly through the CARE booking backend. Study programme and modules are discovered automatically. |
| [`iubh-course-registration-enforcer.js`](iubh-course-registration-enforcer.js) | Exports a digital course book as a clean, paginated PDF with vector formulas and expanded tables. |

Both are personal tools, not affiliated with or endorsed by IU. Read the [disclaimer](#disclaimer) before using them.

## Installation

1. Install the Tampermonkey browser extension (Chrome or another Chromium browser is assumed; the PDF exporter relies on Chrome's print engine).
2. Open the raw view of the script you want and let Tampermonkey install it:
   - `https://git.ciepiela.org/dawid/iubh-tampermonkey-course-registration/raw/branch/main/iubh-course-registration-enforcer.js`
   - `https://git.ciepiela.org/dawid/iubh-tampermonkey-course-registration/raw/branch/main/iubh-course-registration-enforcer.js`
3. Reload myCampus.

The first time a script contacts another IU host, Tampermonkey asks for permission. Allow it for the domain.

---

## Course registration (`script.js`)

Adds a small panel to the bottom right of **Study organization -> Course Booking** (`/study-management/study-plan`).

![Panel on the course booking page](assets/course-registration.png)

### Usage

1. Open Course Booking in myCampus once, so that you are logged in to CARE.
2. Pick the study programme and the subject in the panel. Subjects are grouped by semester or elective block:
   - `✓` marks a subject you have already booked,
   - `–` and "(not offered)" marks a subject without a bookable course right now.
3. Press **Book** or **Cancel booking**. Cancelling asks for confirmation first.
4. The status line shows the result. After every action the script reloads your bookings from CARE and reports what is actually stored there, not what the request claimed.

**Reload** repeats the discovery, for example after you logged in again.

### How it works

Earlier versions needed the booking ID, curriculum entry IDs and lecture series IDs to be copied by hand from the browser's network traces. That is no longer necessary. The script:

1. loads the CARE registration page (`care-fs.iu.org`) and reads your booking (your study programme enrolment) and the page ID from it,
2. fetches the same JSON endpoints the page itself uses: `fetchCurriculumEntry`, `fetchCourses`, `fetchCourseTickets` and `fetchEnrolmentPeriods`,
3. walks the curriculum (category → module → subject) and matches every subject to its course and lecture series,
4. sends `BookCourse` or `CancelBooking` with those IDs.

Requests go out through `GM_xmlhttpRequest` with your existing CARE session. No credentials are stored or handled by the script.

### Several study programmes

The programme CARE shows by default is found automatically and listed as "Study programme &lt;booking ID&gt;". Further programmes have to be added by booking ID. Use the Tampermonkey menu of the script:

- **Add study programme (booking ID)**
- **Rename selected study programme**
- **Remove selected study programme**

The list and your last selection are kept in Tampermonkey's storage, so script updates do not reset them.

### Notes

- The script calls the booking endpoint directly and therefore skips the checks the booking page does in the browser (credit limits, blocked modules). CARE still decides whether a booking is accepted.
- "Not logged in to CARE" means the session expired: open Course Booking again and press **Reload**.

---

## Course book PDF exporter (`course-book-pdf-exporter.user.js`)

Adds a panel to the bottom left of myCampus. Open a digital course book (`/learn/courses/<course>/script`) and use:

| Control | Effect |
| --- | --- |
| **Export Full Book PDF** | Captures the book, following "next" navigation if the book is split into sections, then opens the print dialog. |
| **Export Loaded View** | Captures only what is currently loaded. |
| **Stop & Save Now** | Stops a running capture and prints what was collected so far. |
| **Debug Logs** | Writes details (image audit, formula counts) to the browser console. |

In the print dialog choose **Save as PDF**. The suggested file name is `<course code>_<book title>`.

![Panel on the course book webview page](assets/course-book-export.png)

### What the export contains

- A cover page with course code, book title and export date.
- A running header (`<course code> - IU Lernskript`) and a page number in the footer.
- Formulas as vector graphics, so they stay sharp at any zoom.
- Images embedded into the document, with caption and source kept together.
- Tables opened from their preview and printed in full. A table with a caption stays together with it; long tables continue on the next page with a repeated header row.
- Tables that are too wide for the text column are turned sideways on a page of their own and split over several pages if needed, marked "(Fortsetzung)".

### Print settings

- **Paper size:** the script sets A4 portrait. Header, footer and page numbers are positioned for A4 only.
- **Margins:** top and bottom spacing is built into the document, so "None" and "Default" give the same result.
- **Scale:** leave at 100 % (default).

### Keep the tab in the foreground

The site renders formulas lazily and opens tables in an animated overlay. Both stall while the tab is in the background. The exporter pauses and says so in its status line, but the simplest rule is: leave the book tab visible until the print dialog appears. A large book (1,500+ formulas, dozens of tables) takes a few minutes.

When tables are expanded, the status line reports `Expanded x/y tables`. A table that could not be opened is replaced by a short note in the PDF.

### Known limits

- Tested with Chrome on German-language course books; caption detection covers "Abbildung/Tabelle" and "Figure/Table", source lines "Quelle:" and "Source:".
- Page numbers are generated for up to 1,000 pages.
- The sideways decision uses the table's measured minimum width; the thresholds are constants near the top of the table code (`PRINT_COLUMN_PX`, `LANDSCAPE_ROWS_PER_PAGE`).
- The page structure of myCampus changes from time to time. If something is missing in the PDF, enable **Debug Logs** and check the console.

---

## Disclaimer

- These scripts are provided as they are, without warranty. Use them at your own risk and in line with IU's terms of use and examination regulations.
- The registration script changes your real course bookings. Check the result in Course Booking.
- Course books are copyrighted material of IU. The exporter is meant for your personal study copy; do not share or publish the exported PDFs.

## License

See [LICENSE](LICENSE).

Happy studying!
