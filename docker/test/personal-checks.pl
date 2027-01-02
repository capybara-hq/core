use strict;
use warnings;
use Test::More;
use JSON::PP;
use FindBin qw($Bin);
require './docker/personal.pl';

my $m=decode_json(read_file(shift));
my $id=$m->{services}{api}{environment}{CAPYBARA_DEPLOYMENT__ID};
check_model($m,$id);
# Compose 2.34.0 defaults to 0440 root:root, which these services' users cannot read.
is($m->{services}{postgres}{configs}[0]{mode},'0444','the postgres user can read its local authentication file');
is($m->{services}{'seaweedfs-s3'}{secrets}[0]{mode},'0444','the seaweed user can read its identities');
for my $change (
 sub {$_[0]{services}{api}{environment}{CAPYBARA_DIRECT_CHAT}='TRUE'},
 sub {delete $_[0]{services}{'store-api-control'}},
 sub {$_[0]{services}{'store-worker-standard'}{command}[0]='foreign'},
 sub {$_[0]{services}{'store-gateway-control'}{volumes}[0]{read_only}=0},
 sub {$_[0]{services}{'store-gateway-control'}{volumes}[0]{read_only}=1},
 sub {$_[0]{services}{'store-gateway-control'}{volumes}[0]{volume}{subpath}='other'},
 sub {$_[0]{services}{'store-api-standard'}{volumes}[0]{source}='pg-socket'},
 sub {my $v=$_[0]{services}{'store-api-standard'}{volumes}; push @$v,$v->[0]},
 sub {$_[0]{services}{'store-api-control'}{cap_add}=['SYS_ADMIN']},
 sub {$_[0]{services}{'store-api-control'}{ports}=[{}]},
 sub {$_[0]{services}{web}{ports}[0]{host_ip}='0.0.0.0'},
 sub {push @{$_[0]{services}{api}{volumes}}, {source=>'other',target=>'/unexpected'}},
 sub {$_[0]{services}{api}{image}=$_[0]{services}{worker}{image}},
){
 my $copy=decode_json(encode_json($m));
 $change->($copy);
 ok(!eval {check_model($copy,$id);1},'refuses inconsistent Compose');
}
my $fixture=decode_json(read_file(shift));
my $slot='store-api-control';
my ($c)=grep {$_->{Name} =~ /store-api-control/} values %{$fixture->{container}};
my $image=$fixture->{image}{$c->{Config}{Image}};
check_container($m,$slot,$c,$image);
{
 # A partial create can leave a container without its verified slot inventory.
 local *main::inspect=sub {
  die "Unexpected inspect" unless $_[0] eq 'image' && $_[1] eq $c->{Config}{Image};
  return [$image];
 };
 ok(eval {check_project($m,{$slot=>$c},{$slot=>'fixture'},{},0);1},'verified partial slot passes the pre-retirement check');
 eval {check_project($m,{$slot=>$c},{'store-worker-standard'=>'fixture'},{},0)};
 is($@,"personal: Missing services or inconsistent images, volumes or networks. Restore the matching project.\n",
     'partial slot requires its own verified inventory before retirement');
}
for my $change (
 sub {$_[0]{Config}{Cmd}[0]='other'},
 sub {$_[0]{Image}='wrong'},
 sub {$_[0]{HostConfig}{ReadonlyRootfs}=0},
 sub {$_[0]{HostConfig}{MemorySwap}=211812352},
 sub {$_[0]{HostConfig}{CapAdd}=['SYS_ADMIN']},
 sub {$_[0]{HostConfig}{PortBindings}={other=>[]}},
 sub {$_[0]{HostConfig}{NetworkMode}='bridge'},
 sub {$_[0]{Mounts}[0]{RW}=1},
 sub {push @{$_[0]{Mounts}}, {Destination=>'/other'}},
 sub {push @{$_[0]{Config}{Env}}, 'EXTRA=1'},
){
 my $copy=decode_json(encode_json($c));
 $change->($copy);
 ok(!eval {check_container($m,$slot,$copy,$image);1},'refuses unsafe inspected slot');
}
my $plugins='/var/lib/capybara/plugins';
for my $name (qw(api worker gateway init ipc-init)) {
 my ($kernel)=grep {$_->{Config}{Labels}{'com.docker.compose.service'} eq $name} values %{$fixture->{container}};
 my $base=$fixture->{image}{$kernel->{Config}{Image}};
 ok(eval {check_container($m,$name,$kernel,$base);1},"accepts $name with inherited plugin volume");
 next unless $name eq 'api';
 for my $change (
  sub {s/^CAPYBARA_DIRECT_CHAT=false$/CAPYBARA_DIRECT_CHAT=true/ for @{$_[0]{Config}{Env}}},
  sub {pop @{$_[0]{Mounts}}},
  sub {push @{$_[0]{Mounts}}, $_[0]{Mounts}[-1]},
  sub {delete $_[1]{Config}{Volumes}{$plugins}},
  sub {$_[1]{Config}{Volumes}{'/other'}={}; $_[0]{Mounts}[-1]{Destination}='/other'},
  sub {$_[0]{Mounts}[-1]{Name}='named'},
  sub {$_[0]{Mounts}[-1]{Driver}='other'},
  sub {$_[0]{Mounts}[-1]{RW}=0},
  sub {$_[0]{HostConfig}{Mounts}=[{Target=>$plugins}]},
  sub {$_[0]{HostConfig}{Binds}=["other:$plugins:rw"]},
 ) {
  my ($copy,$img)=@{decode_json(encode_json([$kernel,$base]))};
  $change->($copy,$img);
  ok(!eval {check_container($m,$name,$copy,$img);1},'rejects missing or substituted plugin volume');
 }
 my $other=decode_json(encode_json($c));
 push @{$other->{Mounts}},$kernel->{Mounts}[-1];
 local $image->{Config}{Volumes}={$plugins=>{}};
 ok(!eval {check_container($m,$slot,$other,$image);1},'slot cannot inherit kernel volume');
}
# rc.250 on Docker Desktop 29.10.2 / Compose 5.8.1 (arm64), created only.
# Expand the verified slot names and destinations from the sanitized projection.
# The plugin volume name is synthetic. No daemon paths or container IDs are needed.
my $capture=file_json("$Bin/personal-mac-mounts.json");
my $mac=$capture->{services};
my @stores=map {("store-$_-control","store-$_-standard")} qw(api worker gateway);
is_deeply([sort keys %$mac],[sort (@stores,'ipc-init')],'seven captured mount records');
for my $name (@stores,'ipc-init') {
 my ($original)=grep {$_->{Config}{Labels}{'com.docker.compose.service'} eq $name}
     values %{$fixture->{container}};
 my $base=$fixture->{image}{$original->{Config}{Image}};
 my $row=decode_json(encode_json($original));
 $row->{Mounts}=$mac->{$name}{Mounts};
 delete $row->{HostConfig}{Mounts};
 $row->{HostConfig}{Binds}=$mac->{$name}{HostConfig}{Binds};
 my $validate=sub {check_container($m,$name,$_[0],$base,{}); 1};
 my $refusal="personal: Unexpected $name image, command, mounts or privileges. Restore the matching release.\n";
 if ($name eq 'ipc-init') {
  is(scalar @{$row->{HostConfig}{Binds}},6,'initializer has six explicit declarations');
  is_deeply([sort @{$row->{HostConfig}{Binds}}],
      [sort map {"capybara-personal_${_}:/slots/${_}:rw"} @stores],'initializer declares each fixed slot once');
  ok(eval {$validate->($row)},'initializer accepts six captured writable slots and inherited plugins');
  check_initializer_cases($row,$base,$refusal);
  next;
 }

 my $source="capybara-personal_$name";
 my $bind="${source}:/ipc:ro";
 is_deeply($row->{HostConfig}{Binds},[$bind],"$name has exactly its own read-only declaration");
 ok(eval {$validate->($row)},"$name accepts its exact read-only named volume");

 my $other='capybara-personal_'.($name eq $stores[0] ? $stores[1] : $stores[0]);
 my $structured={Type=>'volume',Source=>$source,Target=>'/ipc',ReadOnly=>JSON::PP::true};
 for my $case (
  ['missing declaration',sub {delete $_[0]{HostConfig}{Binds}}],
  ['null declaration',sub {$_[0]{HostConfig}{Binds}=undef}],
  ['empty declaration',sub {$_[0]{HostConfig}{Binds}=[]}],
  ['non-array declaration',sub {$_[0]{HostConfig}{Binds}=$bind}],
  ['trailing newline',sub {$_[0]{HostConfig}{Binds}=["$bind\n"]}],
  ['structured only',sub {delete $_[0]{HostConfig}{Binds}; $_[0]{HostConfig}{Mounts}=[$structured]}],
  ['duplicate',sub {push @{$_[0]{HostConfig}{Binds}},$bind}],
  ['extra',sub {push @{$_[0]{HostConfig}{Binds}},"${other}:/extra:ro"}],
  ['wrong slot',sub {$_[0]{HostConfig}{Binds}=["${other}:/ipc:ro"]}],
  ['host path',sub {$_[0]{HostConfig}{Binds}=['/tmp/not-a-volume:/ipc:ro']}],
  ['wrong target',sub {$_[0]{HostConfig}{Binds}=["${source}:/other:ro"]}],
  ['writable',sub {$_[0]{HostConfig}{Binds}=["${source}:/ipc:rw"]}],
  ['implicit mode',sub {$_[0]{HostConfig}{Binds}=["${source}:/ipc"]}],
  ['unknown option',sub {$_[0]{HostConfig}{Binds}=["$bind,z"]}],
  ['mixed declarations',sub {$_[0]{HostConfig}{Mounts}=[$structured]}],
  ['conflicting declarations',sub {$_[0]{HostConfig}{Mounts}=[{%$structured,Source=>$other}]}],
  ['missing mount',sub {$_[0]{Mounts}=[]}],
  ['duplicate mount',sub {push @{$_[0]{Mounts}},$_[0]{Mounts}[0]}],
  ['wrong effective source',sub {$_[0]{Mounts}[0]{Name}=$other}],
  ['wrong effective driver',sub {$_[0]{Mounts}[0]{Driver}='other'}],
  ['effective host bind',sub {$_[0]{Mounts}[0]{Type}='bind'}],
  ['effective writable',sub {$_[0]{Mounts}[0]{RW}=JSON::PP::true}],
  ['missing RW',sub {delete $_[0]{Mounts}[0]{RW}}],
  ['numeric RW',sub {$_[0]{Mounts}[0]{RW}=0}],
  ['string RW',sub {$_[0]{Mounts}[0]{RW}='0'}],
  ['null RW',sub {$_[0]{Mounts}[0]{RW}=undef}],
  ['unexpected subpath',sub {$_[0]{Mounts}[0]{Subpath}='other'}],
  ['wrong destination',sub {$_[0]{Mounts}[0]{Destination}='/other'}],
  ['misleading source',sub {$_[0]{Mounts}[0]{Source}={}}],
  ['numeric source',sub {$_[0]{Mounts}[0]{Source}=1}],
  ['unknown propagation',sub {$_[0]{Mounts}[0]{Propagation}='shared'}],
  ['mode mismatch',sub {$_[0]{Mounts}[0]{Mode}='rw'}],
 ) {
  my ($label,$change)=@$case;
  my $bad=decode_json(encode_json($row));
  $change->($bad);
  eval {$validate->($bad)};
  is($@,$refusal,"$name rejects $label");
 }
}
# Compose 2.34.0, same Engine, platform and signed inputs, create only. All
# names, targets and RW values matched the 5.8.1 capture. Expand only the
# observed differences. Source paths are synthetic daemon metadata.
my $legacy=$capture->{compose234};
my (%structured,%bind_rows);
for my $name (@stores,'ipc-init') {
 my ($c)=grep {$_->{Config}{Labels}{'com.docker.compose.service'} eq $name} values %{$fixture->{container}};
 my $row=decode_json(encode_json($c));
 $row->{Mounts}=decode_json(encode_json($mac->{$name}{Mounts}));
 $row->{HostConfig}{Binds}=$mac->{$name}{HostConfig}{Binds};
 $bind_rows{$name}=decode_json(encode_json($row));
 my $host=$row->{HostConfig};
 $host->{Binds}=$legacy->{Binds};
 $host->{Mounts}=[];
 for my $v (@{$row->{Mounts}}) {
  next if $v->{Destination} eq $plugins;
  unshift @{$host->{Mounts}}, {%{$legacy->{$name eq 'ipc-init' ? $name : 'store'}},
      Source=>$v->{Name},Target=>$v->{Destination}};
  $v->{Mode}=$legacy->{Mode};
  $v->{Source}="/daemon/volumes/$v->{Name}/_data";
 }
 $structured{$name}=$row;
}
my $verify=sub {
 my ($name,$row)=@_;
 check_container($m,$name,$row,$fixture->{image}{$row->{Config}{Image}},{});
 return 1;
};
for my $name (@stores,'ipc-init') {
 ok(eval {$verify->($name,$structured{$name})},"Compose 2.34.0 accepts captured $name");
}
my $init='ipc-init';
for my $case (
 [$slot,'missing Binds',sub {delete $_[0]{Binds}}],
 [$slot,'missing VolumeOptions',sub {delete $_[1]{VolumeOptions}}],
 [$init,'explicit false ReadOnly',sub {$_[1]{ReadOnly}=JSON::PP::false}],
 [$slot,'empty Binds',sub {$_[0]{Binds}=[]}],
 [$slot,'both forms',sub {$_[0]{Binds}=$bind_rows{$slot}{HostConfig}{Binds}}],
 [$init,'split forms',sub {pop @{$_[0]{Mounts}}; $_[0]{Binds}=[$bind_rows{$init}{HostConfig}{Binds}[0]]}],
 [$slot,'no declarations',sub {delete $_[0]{Mounts}}],
 [$slot,'non-array declarations',sub {$_[0]{Mounts}={}}],
 [$slot,'non-object declaration',sub {$_[0]{Mounts}[0]=1}],
 [$slot,'extra declaration',sub {push @{$_[0]{Mounts}},$_[1]}],
 [$init,'missing declaration',sub {pop @{$_[0]{Mounts}}}],
 [$init,'duplicate at fixed count',sub {$_[0]{Mounts}[1]=$_[1]}],
 [$init,'wrong source',sub {$_[1]{Source}=$_[0]{Mounts}[1]{Source}}],
 [$init,'wrong target',sub {$_[1]{Target}=$_[0]{Mounts}[1]{Target}}],
 [$init,'declared plugins',sub {$_[1]{Target}=$plugins}],
 [$slot,'host path',sub {$_[1]{Source}='/tmp/other'}],
 [$slot,'bind type',sub {$_[1]{Type}='bind'}],
 [$slot,'missing ReadOnly',sub {delete $_[1]{ReadOnly}}],
 [$slot,'writable declaration',sub {$_[1]{ReadOnly}=JSON::PP::false}],
 [$slot,'numeric true',sub {$_[1]{ReadOnly}=1}],
 [$init,'read-only declaration',sub {$_[1]{ReadOnly}=JSON::PP::true}],
 [$init,'numeric false',sub {$_[1]{ReadOnly}=0}],
 [$init,'null ReadOnly',sub {$_[1]{ReadOnly}=undef}],
 [$init,'string false',sub {$_[1]{ReadOnly}='false'}],
 [$slot,'null VolumeOptions',sub {$_[1]{VolumeOptions}=undef}],
 [$slot,'volume subpath',sub {$_[1]{VolumeOptions}={Subpath=>'other'}}],
 [$slot,'driver options',sub {$_[1]{VolumeOptions}={DriverConfig=>{Name=>'local'}}}],
 [$slot,'extra field',sub {$_[1]{Consistency}=''}],
 [$slot,'effective subpath',sub {$_[2]{Subpath}='other'}],
 [$slot,'effective driver',sub {$_[2]{Driver}='other'}],
 [$slot,'effective propagation',sub {$_[2]{Propagation}='shared'}],
 [$slot,'effective writable',sub {$_[2]{RW}=JSON::PP::true}],
 [$init,'effective read-only',sub {$_[2]{RW}=JSON::PP::false}],
 [$init,'wrong effective name',sub {$_[2]{Name}='foreign'}],
 [$init,'wrong effective path',sub {$_[2]{Destination}='/ipc'}],
 [$init,'missing plugins',sub {shift @{$_[3]}}],
 [$slot,'structured ro',sub {$_[2]{Mode}='ro'}],
 [$init,'structured rw',sub {$_[2]{Mode}='rw'}],
 [$slot,'uppercase Z',sub {$_[2]{Mode}='Z'}],
 [$slot,'compound mode',sub {$_[2]{Mode}='ro,z'}],
 [$slot,'empty mode',sub {$_[2]{Mode}=''}],
) {
 my ($name,$label,$mutate)=@$case;
 my $bad=decode_json(encode_json($structured{$name}));
 my $host=$bad->{HostConfig};
 my ($effective)=grep {$_->{Destination} ne $plugins} @{$bad->{Mounts}};
 $mutate->($host,$host->{Mounts}[0],$effective,$bad->{Mounts});
 eval {$verify->($name,$bad)};
 is($@,"personal: Unexpected $name image, command, mounts or privileges. Restore the matching release.\n",
     "$name rejects $label with structured mounts");
}
for my $name ($slot,$init) {
 my $row=$bind_rows{$name};
 $row->{Mounts}[-1]{Mode}='z';
 eval {$verify->($name,$row)};
 is($@,"personal: Unexpected $name image, command, mounts or privileges. Restore the matching release.\n",
     "$name rejects effective z with Binds");
}
done_testing();

sub check_initializer_cases {
 my ($row,$base,$refusal)=@_;
 my $name='ipc-init';
 my $model_error="personal: Unexpected Compose configuration. Restore the published checkout.\n";
 my $project_error="personal: Missing services or inconsistent images, volumes or networks. Restore the matching project.\n";
 my $copy=sub {decode_json(encode_json($_[0]))};
 my $validate=sub {check_container($m,$name,$_[0],$_[1]//$base,$_[2]//{}); 1};
 my $reject=sub {
  my ($label,$change)=@_;
  my ($bad,$image)=@{$copy->([$row,$base])};
  $change->($bad,$image);
  eval {$validate->($bad,$image)};
  is($@,$refusal,"initializer rejects $label");
 };
 my $model=$copy->($m);
 my $volumes=$model->{services}{$name}{volumes};
 my $permuted=$copy->($row);
 @$volumes=reverse @$volumes;
 my $binds=$permuted->{HostConfig}{Binds};
 push @$binds,shift @$binds;
 my $mounts=$permuted->{Mounts};
 push @$mounts,splice(@$mounts,0,2);
 for my $mount (@$mounts) {
  next if $mount->{Destination} eq $plugins;
  $mount->{Source}="/daemon/volumes/$mount->{Name}/_data";
 }
 ok(eval {check_model($model,$id); check_container($model,$name,$permuted,$base,{}); 1},
     'initializer matches independent model, declaration and mount order');

 my $structured={Type=>'volume',Source=>"capybara-personal_$stores[0]",Target=>"/slots/$stores[0]"};
 for my $case (
  ['absent Binds',sub {delete $_[0]{HostConfig}{Binds}}],
  ['null Binds',sub {$_[0]{HostConfig}{Binds}=undef}],
  ['empty Binds',sub {$_[0]{HostConfig}{Binds}=[]}],
  ['scalar Binds',sub {$_[0]{HostConfig}{Binds}='other'}],
  ['structured only',sub {delete $_[0]{HostConfig}{Binds}; $_[0]{HostConfig}{Mounts}=[$structured]}],
  ['mixed declarations',sub {$_[0]{HostConfig}{Mounts}=[$structured]}],
  ['empty structured declarations',sub {$_[0]{HostConfig}{Mounts}=[]}],
  ['null structured declarations',sub {$_[0]{HostConfig}{Mounts}=undef}],
  ['extra declaration',sub {push @{$_[0]{HostConfig}{Binds}},'capybara-personal_pg-socket:/slots/pg-socket:rw'}],
  ['extra mount',sub {push @{$_[0]{Mounts}}, {Destination=>'/extra'}}],
  ['missing mounts',sub {delete $_[0]{Mounts}}],
  ['malformed mounts',sub {$_[0]{Mounts}={}}],
  ['missing inherited plugins',sub {splice @{$_[0]{Mounts}},0,1}],
  ['duplicate plugins',sub {push @{$_[0]{Mounts}},$_[0]{Mounts}[0]}],
  ['named plugins',sub {$_[0]{Mounts}[0]{Name}='named'}],
  ['wrong plugins driver',sub {$_[0]{Mounts}[0]{Driver}='other'}],
  ['read-only plugins',sub {$_[0]{Mounts}[0]{RW}=JSON::PP::false}],
  ['explicit plugins',sub {push @{$_[0]{HostConfig}{Binds}},"other:$plugins:rw"}],
  ['missing image VOLUME',sub {delete $_[1]{Config}{Volumes}{$plugins}}],
  ['extra capability',sub {push @{$_[0]{HostConfig}{CapAdd}},'SYS_ADMIN'}],
  ['both capability names',sub {$_[0]{HostConfig}{CapAdd}=['CAP_CHOWN','CHOWN']}],
  ['another capability',sub {$_[0]{HostConfig}{CapAdd}=['CAP_SYS_ADMIN']}],
  ['writable root',sub {$_[0]{HostConfig}{ReadonlyRootfs}=JSON::PP::false}],
 ) { $reject->(@$case) }
 is_deeply($row->{HostConfig}{CapAdd},['CAP_CHOWN'],'initializer has the capability name Docker Engine 29 reports');
 my $requested=$copy->($row);
 $requested->{HostConfig}{CapAdd}=['CHOWN'];
 ok(eval {$validate->($requested)},'initializer accepts the capability name as requested');
 is($row->{Mounts}[0]{Destination},$plugins,'captured mount zero is the inherited volume');
 eval {$validate->($row,$base,{$row->{Mounts}[0]{Name}=>1})};
 is($@,$refusal,'initializer rejects reuse of an anonymous volume in the project');

 my $inventory=sub {
  my ($items)=@_;
  local *main::docker=sub {
   return '' if $_[0] eq 'ps' || ($_[0] eq 'network' && $_[1] eq 'ls');
   return join("\n",keys %$items) if $_[0] eq 'volume' && $_[1] eq 'ls';
   die "Unexpected Docker operation" unless $_[0] eq 'volume' && $_[1] eq 'inspect';
   return encode_json([map {$items->{$_}} @_[2..$#_]]);
  };
  my (undef,$verified)=inventory($id);
  return $verified;
 };
 my $items={map {my $key="capybara-personal_$_"; ($key=>$fixture->{volume}{$key})} @stores};
 my %inventory=%{$inventory->($items)};
 is_deeply([sort keys %inventory],[sort @stores],'inventory verifies exactly six initializer volumes');
 for my $case (
  ['driver',sub {$_[0]{Driver}='other'}],
  ['options',sub {$_[0]{Options}={device=>'/tmp/other'}}],
  ['deployment',sub {$_[0]{Labels}{'dev.capybara.personal'}='other'}],
  ['project',sub {$_[0]{Labels}{'com.docker.compose.project'}='other'}],
  ['slot',sub {$_[0]{Labels}{'com.docker.compose.volume'}=$stores[1]}],
 ) {
  my $bad=$copy->($items);
  $case->[1]->($bad->{"capybara-personal_$stores[0]"});
  eval {$inventory->($bad)};
  is($@,"personal: Conflicting Docker resources. Restore the original private state and Docker Engine.\n",
      "initializer inventory rejects wrong $case->[0]");
 }
 local *main::inspect=sub {
  die "Unexpected inspect" unless $_[0] eq 'image' && $_[1] eq $row->{Config}{Image};
  return [$base];
 };
 my $partial=sub {check_project($m,{$name=>$row},$_[0],{},0); 1};
 ok(eval {$partial->(\%inventory)},'verified six-slot initializer passes before retirement');
 for my $i (0..$#stores) {
  my $slot=$stores[$i];
  my $other=$stores[($i+1)%@stores];
  my $volume="capybara-personal_$slot";
  my $target="/slots/$slot";
  my $bind="${volume}:${target}:rw";
  my ($b)=grep {$row->{HostConfig}{Binds}[$_] eq $bind} 0..5;
  my ($v)=grep {$row->{Mounts}[$_]{Destination} eq $target} 1..6;
  my ($k)=grep {$volumes->[$_]{source} eq $slot} 0..5;
  die "Incomplete initializer fixture for $slot" unless defined $b && defined $v && defined $k;
  my ($j)=grep {$row->{Mounts}[$_]{Destination} eq "/slots/$other"} 1..6;
  $reject->("$slot and $other exchange destinations",sub {
   my $a=$_[0]{Mounts};
   ($a->[$v]{Destination},$a->[$j]{Destination})=($a->[$j]{Destination},$a->[$v]{Destination});
  });
  $reject->("$slot and $other exchange declared sources",sub {
   my $a=$_[0]{HostConfig}{Binds};
   my ($q)=grep {$a->[$_] eq "capybara-personal_${other}:/slots/${other}:rw"} 0..5;
   $a->[$b]="capybara-personal_${other}:${target}:rw";
   $a->[$q]="${volume}:/slots/${other}:rw";
  });
  my %missing=%inventory;
  delete $missing{$slot};
  eval {$partial->(\%missing)};
  is($@,$project_error,"initializer requires verified inventory for $slot");

  for my $case (
   ['missing',sub {splice @{$_[0]},$k,1}],
   ['extra',sub {push @{$_[0]},$_[0][$k]}],
   ['duplicate',sub {$_[0][$k]=$_[0][($k+1)%6]}],
   ['wrong source',sub {$_[0][$k]{source}=$other}],
   ['wrong target',sub {$_[0][$k]{target}="/slots/$other"}],
   ['bind type',sub {$_[0][$k]{type}='bind'}],
   ['read-only',sub {$_[0][$k]{read_only}=JSON::PP::true}],
   ['explicit read_only',sub {$_[0][$k]{read_only}=JSON::PP::false}],
   ['subpath',sub {$_[0][$k]{volume}{subpath}='other'}],
   ['missing volume options',sub {delete $_[0][$k]{volume}}],
  ) {
   my $bad=$copy->($model);
   $case->[1]->($bad->{services}{$name}{volumes});
   eval {check_model($bad,$id)};
   is($@,$model_error,"initializer rejects $slot model $case->[0]");
  }
  for my $case (
   ['foreign project',"foreign_${slot}:${target}:rw"],
   ['wrong slot',"capybara-personal_${other}:${target}:rw"],
   ['absolute host path',"/tmp/${volume}:${target}:rw"],
   ['relative host path',"./${volume}:${target}:rw"],
   ['wrong target',"${volume}:/slots/${other}:rw"],
   ['nested path',"${volume}:${target}/nested:rw"],
   ['trailing slash',"${volume}:${target}/:rw"],
   ['implicit mode',"${volume}:$target"],
   ['read-only',"${volume}:${target}:ro"],
   ['extra option',"$bind,z"],
   ['propagation',"$bind,rshared"],
   ['repeated mode',"$bind,rw"],
   ['extra colon',"$bind:"],
   ['trailing newline',"$bind\n"],
   ['object',$structured],
   ['null',undef],
   ['numeric',1],
  ) {
   $reject->("$slot declaration $case->[0]",sub {$_[0]{HostConfig}{Binds}[$b]=$case->[1]});
  }
  for my $case (
   ['missing declaration',sub {splice @{$_[0]{HostConfig}{Binds}},$b,1}],
   ['duplicate declaration',sub {push @{$_[0]{HostConfig}{Binds}},$bind}],
   ['substituted declaration',sub {$_[0]{HostConfig}{Binds}[$b]=$_[0]{HostConfig}{Binds}[($b+1)%6]}],
   ['missing mount',sub {splice @{$_[0]{Mounts}},$v,1}],
   ['duplicate mount',sub {push @{$_[0]{Mounts}},$_[0]{Mounts}[$v]}],
   ['substituted mount',sub {$_[0]{Mounts}[$v]=$_[0]{Mounts}[1+$v%6]}],
   ['missing RW',sub {delete $_[0]{Mounts}[$v]{RW}}],
   ['missing Mode',sub {delete $_[0]{Mounts}[$v]{Mode}}],
   ['missing Propagation',sub {delete $_[0]{Mounts}[$v]{Propagation}}],
   ['non-object mount',sub {$_[0]{Mounts}[$v]='bad'}],
  ) { $reject->("$slot $case->[0]",$case->[1]) }
  for my $case (
   ['Name',"capybara-personal_$other"],['Name','a' x 64],
   ['Driver','other'],['Type','bind'],['Destination',"/slots/$other"],
   ['Mode','ro'],['Mode','rw,z'],['Mode',''],['Propagation','shared'],
   ['RW',JSON::PP::false],['RW',1],['RW','true'],['RW',undef],
   ['Subpath','nested'],['Source',{}],['Source',1],['Source',''],
  ) {
   my ($key,$value)=@$case;
   $reject->("$slot effective $key ".encode_json([$value]),sub {$_[0]{Mounts}[$v]{$key}=$value});
  }
  # Even a coordinated substitution across all three lists must fail the fixed model.
  my $wrong=$copy->($model);
  $wrong->{services}{$name}{volumes}[$k]{source}='pg-socket';
  my $bad=$copy->($row);
  $bad->{HostConfig}{Binds}[$b]="capybara-personal_pg-socket:${target}:rw";
  $bad->{Mounts}[$v]{Name}='capybara-personal_pg-socket';
  eval {check_model($wrong,$id); check_container($wrong,$name,$bad,$base,{})};
  is($@,$model_error,"initializer rejects coordinated pg-socket substitution for $slot");
 }
}
