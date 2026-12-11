#!/bin/sh
# Every TestFlight upload needs a build number higher than the last one.
# The generated project carries CURRENT_PROJECT_VERSION = 1, so stamp
# Xcode Cloud's ever-increasing build number in before archiving
# (same pattern as sundial's ci_pre_xcodebuild.sh).
set -eu
if [ "${CI_XCODEBUILD_ACTION:-}" = "archive" ]; then
  cd "$CI_PRIMARY_REPOSITORY_PATH/ios"
  sed -i '' "s/CURRENT_PROJECT_VERSION = [0-9]*;/CURRENT_PROJECT_VERSION = $CI_BUILD_NUMBER;/" \
    Concerts.xcodeproj/project.pbxproj
fi
