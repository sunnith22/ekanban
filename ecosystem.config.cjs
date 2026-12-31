module.exports = {
  apps: [
    {
      name: "psa-preparation",
      cwd: __dirname,
      script: "./dist/main.js",
      instances: 1,
      watch: false,
      autorestart: true,
      restart_delay: 10000,
      time: true,
      kill_timeout: 30000,
    },
  ],
};
