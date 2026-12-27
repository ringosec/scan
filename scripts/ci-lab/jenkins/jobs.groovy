import jenkins.model.Jenkins
import org.jenkinsci.plugins.workflow.job.WorkflowJob
import org.jenkinsci.plugins.workflow.cps.CpsScmFlowDefinition
import hudson.plugins.git.*
new File('/repos').listFiles().findAll { it.name.startsWith('jenkins-') && it.directory }.each { dir ->
  def job = Jenkins.get().getItem(dir.name) ?: Jenkins.get().createProject(WorkflowJob, dir.name)
  def scm = new GitSCM([new UserRemoteConfig("file://${dir}", null, null, null)], [new BranchSpec('*/main')], null, null, [])
  job.definition = new CpsScmFlowDefinition(scm, 'Jenkinsfile')
  job.save()
  job.scheduleBuild2(0)
}
