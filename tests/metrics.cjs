// Loaded by the native test harness only.
const fs = require("node:fs")
setInterval(() => {
  const {rss,heapUsed,external}=process.memoryUsage()
  fs.writeFileSync(process.env.MEMORY_LOG,JSON.stringify({rss,heapUsed,external}))
},500).unref()
