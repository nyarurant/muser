#!/usr/bin/env node
'use strict';
require('../src/browser-proxy/cli').runCli(process.argv.slice(2), 'museproxy');
