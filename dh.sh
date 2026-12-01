#!/bin/bash
# Deploy RSMS Hosting (created by Fo, Dec 1 2026)
set -e
cd ~/rsms
firebase deploy --only hosting --project rsms-a84ff
