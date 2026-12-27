FROM node:24-bookworm-slim AS node
FROM jenkins/jenkins:lts-jdk21
COPY --from=node /usr/local/ /opt/node/
ENV PATH=/opt/node/bin:$PATH JAVA_OPTS="-Djenkins.install.runSetupWizard=false -Dhudson.plugins.git.GitSCM.ALLOW_LOCAL_CHECKOUT=true -Xmx1g"
RUN jenkins-plugin-cli --plugins workflow-aggregator git
COPY jobs.groovy /usr/share/jenkins/ref/init.groovy.d/jobs.groovy
