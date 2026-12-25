Optional: old .xls chronograph files without the internet

Range Book reads chronograph exports in .csv, .txt and .xlsx by itself, with no download.
An old .xls file needs a free spreadsheet reader called SheetJS. By default the browser
downloads it from cdnjs the first time you import one.

If you'd rather not depend on the internet, download this file:
  https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js
and save it in this folder as  xlsx.full.min.js  before building the Docker image.
The app checks here first and only falls back to cdnjs if it isn't found.
