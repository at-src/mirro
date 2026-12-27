// Link a failed check directly to its source. Keep fixture data, credentials
// and browser output out of the annotation. This does not handle the error.
process.on("uncaughtExceptionMonitor", error => {
  const match = error?.stack?.match(/\/web\/tests\/([\w-]+\.mjs):(\d+):(\d+)/);
  if (match) {
    const [,file,line,col] = match;
    console.error(`::error file=web/tests/${file},line=${line},col=${col}::Browser check failed in ${file} at line ${line}`);
  }
});
